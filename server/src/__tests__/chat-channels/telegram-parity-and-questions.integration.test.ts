import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  authUsers,
  chatActions,
  chatConversations,
  chatEndpointLeases,
  chatEndpoints,
  chatExternalPrincipals,
  chatPublications,
  companyMemberships,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import {
  enqueueIssueInteractionChatPublications,
  TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
  telegramChatSdkCallbackData,
} from "../../services/chat-interaction-publications.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { createChatChannelHarness } from "./harness.js";
import {
  describeEmbeddedPostgres,
  FakeChatSdkRuntime,
  fakeTelegramFetch,
  makeMessage,
  makeThread,
  type TestDb,
} from "./providers.js";

describeEmbeddedPostgres("chat channels: telegram parity and Q01-Q11 interactions", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => {
    db = h.db;
  });

  const {
    seedCompany,
    createService,
    configuredTelegramEndpoint,
    deliverMessage,
    qualifySetupRoundTrip,
  } = h;

  async function seedLinkedTelegramConversation() {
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
      if (
        url.endsWith("/answerCallbackQuery") ||
        url.endsWith("/sendMessage")
      ) {
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 901 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return baseFetch(input);
    }) as typeof globalThis.fetch;

    const { runtime, service, wakeup } = createService(
      new FakeChatSdkRuntime(),
      wrappedFetch,
    );
    const endpoint = await service.create(
      fixture.companyId,
      {
        provider: "telegram",
        assignedAgentId: fixture.assignedAgentId,
        name: "Maya in Telegram",
      },
      "owner-user",
    );
    await service.update(endpoint.id, { allowUnlinkedPeople: true }, "owner-user");
    await service.configure(
      endpoint.id,
      {
        action: "configure",
        credentials: { botToken: "123456:telegram-interaction-test" },
      },
      "owner-user",
    );
    const callbacks = runtime.configurations.get(endpoint.id)?.callbacks;
    if (!callbacks?.onAction) {
      throw new Error("Telegram action callback was not registered");
    }

    const externalUserId = "881234567";
    const endpointRuntime = runtime.get(endpoint.id);
    if (endpointRuntime) {
      for (let i = 100; i < 160; i += 1) {
        endpointRuntime.postResultIds.push(`${externalUserId}:${i}`);
      }
    }
    const dm = makeThread({
      channelId: externalUserId,
      id: `telegram:${externalUserId}`,
      isDM: true,
      name: "Telegram Parity DM",
    });
    let nextThreadPostMessageId = 200;
    dm.post.mockImplementation(async () => ({
      id: `${externalUserId}:${nextThreadPostMessageId++}`,
      threadId: dm.thread.id,
    }));

    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: dm.thread,
      message: makeMessage({
        id: `${externalUserId}:1`,
        text: "Start Telegram parity session",
        userId: externalUserId,
        raw: {
          message_id: 1,
          chat: { id: Number(externalUserId), type: "private", username: "qa_tester" },
        },
      }),
      trigger: "direct_message",
    });
    await qualifySetupRoundTrip(service, endpoint.id, externalUserId);
    await service.test(endpoint.id);

    const [conversation] = await service.listConversations(endpoint.id);
    if (!conversation) throw new Error("Expected Telegram conversation");

    const linkedUserId = `telegram-parity-user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: linkedUserId,
      name: "Telegram Parity User",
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
          eq(chatExternalPrincipals.externalId, externalUserId),
        ),
      );
    if (!principal) throw new Error("Expected Telegram principal");

    const linkIntent = await service.createLinkIntent(endpoint.id, principal.id, 1_800, null);
    const linkToken = new URL(linkIntent.confirmationUrl).searchParams.get("token");
    if (!linkToken) throw new Error("Expected identity link token");
    await service.confirmIdentityLink(linkToken, linkedUserId, null);

    const sendAction = async (
      actionId: string,
      messageId: string,
      callbackId = `cb-${randomUUID()}`,
    ) => {
      await callbacks.onAction!({
        endpointId: endpoint.id,
        provider: "telegram",
        event: {
          actionId,
          adapter: {} as never,
          messageId,
          openModal: async () => undefined,
          raw: {
            id: callbackId,
            data: telegramChatSdkCallbackData(actionId),
            from: { id: Number(externalUserId), first_name: "QA" },
          },
          thread: dm.thread,
          threadId: dm.thread.id,
          user: {
            userId: externalUserId,
            userName: "qa_tester",
            fullName: "QA Tester",
            isBot: false,
            isMe: false,
            isSystem: false,
          },
          value: undefined,
        },
      });
    };

    const replyToCard = async (
      replyToProviderMessageId: string,
      text: string,
      nextMessageId: number,
    ) => {
      const numericReplyId = Number(replyToProviderMessageId.split(":").pop());
      await deliverMessage({
        callbacks,
        endpointId: endpoint.id,
        provider: "telegram",
        thread: dm.thread,
        message: makeMessage({
          id: `${externalUserId}:${nextMessageId}`,
          text,
          userId: externalUserId,
          raw: {
            message_id: nextMessageId,
            chat: { id: Number(externalUserId), type: "private", username: "qa_tester" },
            reply_to_message: {
              message_id: Number.isFinite(numericReplyId) ? numericReplyId : 1,
              from: { id: 919293, is_bot: true },
            },
          },
        }),
        trigger: "direct_message",
      });
    };

    return {
      fixture,
      calls,
      callbacks,
      endpoint,
      runtime,
      service,
      wakeup,
      dm,
      externalUserId,
      conversation,
      linkedUserId,
      principal,
      sendAction,
      replyToCard,
    };
  }

  it("falls back to lease-guarded long polling when no public webhook URL is configured and completes setup via finish", async () => {
    const fixture = await seedCompany();
    const observedMethods: string[] = [];
    const pollingFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      const method = url.split("/").pop() ?? url;
      observedMethods.push(method);
      if (method === "getMe") {
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              id: 774411,
              username: "local_polling_bot",
              first_name: "Local Polling Bot",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "deleteWebhook" || method === "setMyCommands") {
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected Telegram API call: ${url}`);
    }) as typeof globalThis.fetch;

    const runtime = new FakeChatSdkRuntime();
    const { service } = createService(runtime, pollingFetch, {
      publicBaseUrl: "http://localhost:3100",
      webhookPublicBaseUrl: null,
    });

    const created = await service.create(
      fixture.companyId,
      {
        provider: "telegram",
        assignedAgentId: fixture.assignedAgentId,
      },
      "owner-user",
    );

    const configured = await service.configure(
      created.id,
      {
        action: "configure",
        credentials: { botToken: "774411:local-polling-token" },
      },
      "owner-user",
    );

    expect(configured.setup.telegramTransport).toBe("long_polling");
    expect(configured.setup.webhookVerifiedAt).toBeTruthy();
    expect(observedMethods).toContain("getMe");
    expect(observedMethods).toContain("deleteWebhook");
    expect(observedMethods).not.toContain("setWebhook");

    const providerConfig = runtime.configurations.get(created.id)?.providerConfig;
    expect(providerConfig).toMatchObject({
      provider: "telegram",
      transport: "long_polling",
    });

    const leases = await db
      .select()
      .from(chatEndpointLeases)
      .where(eq(chatEndpointLeases.endpointId, created.id));
    expect(leases.length).toBeGreaterThan(0);

    // Finishing before linking the owner's Telegram account is rejected.
    await expect(
      service.finishSlackSetup(created.id, "owner-user"),
    ).rejects.toThrow("Connect your account before finishing setup");

    // Once the owner links their Telegram account, finish activates the endpoint.
    const now = new Date();
    await db
      .insert(authUsers)
      .values({
        id: "owner-user",
        name: "Owner User",
        email: "owner-polling@example.com",
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    await db
      .insert(companyMemberships)
      .values({
        companyId: fixture.companyId,
        principalType: "user",
        principalId: "owner-user",
        status: "active",
        membershipRole: "owner",
      })
      .onConflictDoNothing();
    const [ownerPrincipal] = await db
      .insert(chatExternalPrincipals)
      .values({
        companyId: fixture.companyId,
        provider: "telegram",
        providerAccountId: configured.providerAccountId ?? "774411",
        externalId: "99887766",
        handle: "owner_tg",
        displayName: "Owner TG",
      })
      .returning();
    const ownerIntent = await service.createLinkIntent(
      created.id,
      ownerPrincipal!.id,
      1_800,
      null,
    );
    const ownerToken = new URL(ownerIntent.confirmationUrl).searchParams.get("token")!;
    await service.confirmIdentityLink(ownerToken, "owner-user", null);

    const finished = await service.finishSlackSetup(created.id, "owner-user");
    expect(finished.status).toBe("active");
    expect(finished.setup.step).toBe("complete");
    expect(finished.setup.testSkipped).toBe(true);
  });

  it("supports self-service /connect and /start connect in DM while redirecting groups to private DM without leaking links", async () => {
    const fixture = await seedCompany();
    const { callbacks, endpoint, runtime, service, wakeup } =
      await configuredTelegramEndpoint(fixture);
    const configured = await service.get(endpoint.id);
    expect(configured?.botUsername).toBeTruthy();

    const userId = `tg-self-link-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name: "Self Link Member",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId: fixture.companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "operator",
    });

    if (!callbacks.onSlashCommand) {
      throw new Error("Expected Telegram onSlashCommand callback");
    }

    // 1. Group /connect must never expose a confirmation link in the group.
    await callbacks.onSlashCommand({
      endpointId: endpoint.id,
      provider: "telegram",
      event: {
        channel: {
          id: "telegram:-100999888",
          name: "Team Group",
          isDM: false,
          post: vi.fn(),
        } as never,
        command: "/connect",
        text: "",
        user: {
          userId: "555001",
          userName: "teammate",
          fullName: "Teammate",
          isBot: false,
          isMe: false,
          isSystem: false,
        },
        raw: {
          message_id: 10,
          chat: { id: -100999888, type: "supergroup", title: "Team Group" },
        },
        adapter: {} as never,
        openModal: async () => undefined,
      },
    });
    await service.processPendingProviderEffects();
    const endpointPosts = () => runtime.get(endpoint.id)?.posts ?? [];
    const groupPosts = endpointPosts().filter((p) => p.threadId === "telegram:-100999888");
    expect(groupPosts.length).toBeGreaterThan(0);
    const groupText = String(groupPosts[groupPosts.length - 1]?.text ?? "");
    expect(groupText).toContain(`https://t.me/${configured!.botUsername}?start=connect`);
    expect(groupText).not.toContain("/chat-identity/confirm");
    expect(groupText).not.toContain("token=");

    // 2. DM /start connect creates a single-use link, does not start a task, and previews with botUsername.
    wakeup.mockClear();
    await callbacks.onSlashCommand({
      endpointId: endpoint.id,
      provider: "telegram",
      event: {
        channel: {
          id: "telegram:555001",
          name: "Teammate DM",
          isDM: true,
          post: vi.fn(),
        } as never,
        command: "/start",
        text: "connect",
        user: {
          userId: "555001",
          userName: "teammate",
          fullName: "Teammate",
          isBot: false,
          isMe: false,
          isSystem: false,
        },
        raw: {
          message_id: 11,
          chat: { id: 555001, type: "private", username: "teammate" },
        },
        adapter: {} as never,
        openModal: async () => undefined,
      },
    });
    await service.processPendingProviderEffects();
    expect(wakeup).not.toHaveBeenCalled();

    const dmPosts = endpointPosts().filter((p) => p.threadId === "telegram:555001");
    expect(dmPosts.length).toBeGreaterThan(0);
    const dmText = String(dmPosts[dmPosts.length - 1]?.text ?? "");
    const linkMatch = dmText.match(/token=([a-zA-Z0-9._-]+)/);
    expect(linkMatch?.[1]).toBeTruthy();

    // A follow-up group /connect must not rotate or invalidate the unexpired DM confirmation token.
    await callbacks.onSlashCommand({
      endpointId: endpoint.id,
      provider: "telegram",
      event: {
        channel: {
          id: "telegram:-100999888",
          name: "Team Group",
          isDM: false,
          post: vi.fn(),
        } as never,
        command: "/connect",
        text: "",
        user: {
          userId: "555001",
          userName: "teammate",
          fullName: "Teammate",
          isBot: false,
          isMe: false,
          isSystem: false,
        },
        raw: {
          message_id: 12,
          chat: { id: -100999888, type: "supergroup", title: "Team Group" },
        },
        adapter: {} as never,
        openModal: async () => undefined,
      },
    });

    const preview = await service.previewIdentityLink(linkMatch![1]!, userId);
    expect(preview).toMatchObject({
      provider: "telegram",
      botUsername: configured!.botUsername,
      canConfirm: true,
    });

    const confirmed = await service.confirmIdentityLink(linkMatch![1]!, userId, null);
    expect(confirmed).toMatchObject({
      ok: true,
      endpointId: endpoint.id,
    });

    // Confirmation notice is staged and published to the user's DM.
    await service.processPendingProviderEffects();
    const afterConfirmPosts = endpointPosts().filter((p) => p.threadId === "telegram:555001");
    expect(
      afterConfirmPosts.some((p) =>
        String(p.text ?? "").toLowerCase().includes("connected to paperclip"),
      ),
    ).toBe(true);
  });

  it("handles Q01/Q06 text questions via reply-to-message with validation feedback and single continuation", async () => {
    const ctx = await seedLinkedTelegramConversation();
    const interaction = await issueThreadInteractionService(db).create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        continuationPolicy: "wake_assignee",
        title: "Release tag",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "release_tag",
                prompt: "Enter the semantic release tag (e.g. v1.2.3).",
                required: true,
                answerMode: "text",
                textValidation: {
                  inputType: "text",
                  pattern: "^v\\d+\\.\\d+\\.\\d+$",
                },
              },
            ],
          },
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await ctx.service.processPendingPublications();

    const [pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${interaction.id}:${ctx.endpoint.id}`),
        ),
      );
    expect(pub?.state).toBe("published");
    expect(pub?.providerMessageId).toBeTruthy();

    const [replyAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, ctx.endpoint.id),
          eq(chatActions.kind, "telegram_reply_question"),
        ),
      );
    expect(replyAction?.status).toBe("issued");

    // Invalid answer fails validation, keeps interaction pending, does not wake agent.
    ctx.wakeup.mockClear();
    await ctx.replyToCard(pub!.providerMessageId!, "not-a-semver", 20);
    await ctx.service.processPendingProviderEffects();
    await ctx.service.processPendingPublications();

    const [stillPending] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interaction.id));
    expect(stillPending?.status).toBe("pending");
    expect(ctx.wakeup).not.toHaveBeenCalled();
    expect(
      (ctx.runtime.get(ctx.endpoint.id)?.posts ?? []).some((p) =>
        String(p.text ?? "").toLowerCase().includes("format"),
      ),
    ).toBe(true);

    // Valid answer resolves interaction, settles card, wakes agent once.
    await ctx.replyToCard(pub!.providerMessageId!, "v2.4.0", 21);
    await ctx.service.processPendingPublications();

    const [resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interaction.id));
    expect(resolved?.status).toBe("answered");
    expect(resolved?.result).toMatchObject({
      answers: [
        {
          questionId: "release_tag",
          otherText: "v2.4.0",
        },
      ],
    });
    expect(ctx.wakeup).toHaveBeenCalledTimes(1);

    // Retrying the exact same reply message (e.g. Telegram webhook retry) must
    // be recognized as already consumed and never trigger ordinary message intake
    // or a second wakeup.
    await ctx.replyToCard(pub!.providerMessageId!, "v2.4.0", 21);
    await ctx.service.processPendingPublications();
    expect(ctx.wakeup).toHaveBeenCalledTimes(1);
  });

  it("handles Q03 paginated long single-select (>8 options) and Q04 multi-select toggles with validation", async () => {
    const ctx = await seedLinkedTelegramConversation();

    // --- Q03: 10-option single-select ---
    const q03 = await issueThreadInteractionService(db).create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        continuationPolicy: "wake_assignee",
        title: "Region selection",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "region",
                prompt: "Choose the deployment region.",
                required: true,
                answerMode: "single_select",
                options: Array.from({ length: 10 }, (_, idx) => ({
                  id: `reg_${idx + 1}`,
                  label: `Region ${idx + 1}`,
                })),
              },
            ],
          },
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await ctx.service.processPendingPublications();

    const [q03Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${q03.id}:${ctx.endpoint.id}`),
        ),
      );
    expect(q03Pub?.state).toBe("published");
    expect(q03Pub?.payload.card?.selection?.nextActionId).toBeTruthy();

    const allQ03Actions = (
      await db
        .select()
        .from(chatActions)
        .where(eq(chatActions.endpointId, ctx.endpoint.id))
    ).filter(
      (a) =>
        a.kind === "question_answer" ||
        a.kind === "confirmation_response" ||
        a.kind === "telegram_card_control",
    );
    expect(allQ03Actions.length).toBeGreaterThan(0);
    expect(
      allQ03Actions.every(
        (a) =>
          Buffer.byteLength(telegramChatSdkCallbackData(a.providerActionId), "utf8") <=
          TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
      ),
    ).toBe(true);

    // Advance to page 2 via nextActionId, then select option #9.
    const nextActionId = q03Pub!.payload.card!.selection!.nextActionId!;
    await ctx.sendAction(nextActionId, q03Pub!.providerMessageId!);

    const reg9Action = allQ03Actions.find(
      (a) => a.kind === "question_answer" && a.payload.optionId === "reg_9",
    );
    expect(reg9Action).toBeTruthy();
    ctx.wakeup.mockClear();
    await ctx.sendAction(reg9Action!.providerActionId, q03Pub!.providerMessageId!);
    await ctx.service.processPendingPublications();

    const [q03Resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q03.id));
    expect(q03Resolved?.status).toBe("answered");
    expect(q03Resolved?.result).toMatchObject({
      answers: [{ questionId: "region", optionIds: ["reg_9"] }],
    });
    expect(ctx.wakeup).toHaveBeenCalledTimes(1);

    // --- Q04: multi-select toggles + required validation + submit ---
    const q04 = await issueThreadInteractionService(db).create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        continuationPolicy: "wake_assignee",
        title: "Target platforms",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "platforms",
                prompt: "Select all target platforms.",
                required: true,
                answerMode: "multi_select",
                options: [
                  { id: "web", label: "Web" },
                  { id: "ios", label: "iOS" },
                  { id: "android", label: "Android" },
                ],
              },
            ],
          },
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await ctx.service.processPendingPublications();

    const [q04Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${q04.id}:${ctx.endpoint.id}`),
        ),
      );
    expect(q04Pub?.state).toBe("published");

    const q04Actions = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.endpointId, ctx.endpoint.id));
    const q04ForThis = q04Actions.filter(
      (a) => a.payload.interactionId === q04.id,
    );
    const submitAction = q04ForThis.find((a) => a.kind === "question_answer");
    const q04SelectionOptions = q04Pub?.payload.card?.selection?.options ?? [];
    const webToken = q04SelectionOptions.find((o) => o.label === "Web")?.actionId;
    const iosToken = q04SelectionOptions.find((o) => o.label === "iOS")?.actionId;
    const webToggle = q04ForThis.find(
      (a) => a.kind === "telegram_card_control" && a.providerActionId === webToken,
    );
    const iosToggle = q04ForThis.find(
      (a) => a.kind === "telegram_card_control" && a.providerActionId === iosToken,
    );
    expect(submitAction).toBeTruthy();
    expect(webToggle).toBeTruthy();
    expect(iosToggle).toBeTruthy();

    // Empty submit must be rejected with alert and keep interaction pending.
    ctx.wakeup.mockClear();
    await ctx.sendAction(submitAction!.providerActionId, q04Pub!.providerMessageId!);
    const [q04StillPending] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q04.id));
    expect(q04StillPending?.status).toBe("pending");
    expect(ctx.wakeup).not.toHaveBeenCalled();

    // Concurrent overlapping toggles of Web + iOS must preserve both choices via CAS, then submit.
    await Promise.all([
      ctx.sendAction(webToggle!.providerActionId, q04Pub!.providerMessageId!),
      ctx.sendAction(iosToggle!.providerActionId, q04Pub!.providerMessageId!),
    ]);
    await ctx.sendAction(submitAction!.providerActionId, q04Pub!.providerMessageId!);
    await ctx.service.processPendingPublications();

    const [q04Resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q04.id));
    expect(q04Resolved?.status).toBe("answered");
    expect(
      (q04Resolved?.result as { answers: Array<{ questionId: string; optionIds: string[] }> })
        .answers[0]?.optionIds.slice().sort(),
    ).toEqual(["ios", "web"]);
    expect(ctx.wakeup).toHaveBeenCalledTimes(1);
  });

  it("handles Q05 custom answer, Q08 checklist, Q09 handoff, Q10 suggest_tasks, and Q11 connection_intent", async () => {
    const ctx = await seedLinkedTelegramConversation();

    // --- Q05: single-select with Other… custom answer ---
    const q05 = await issueThreadInteractionService(db).create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        continuationPolicy: "wake_assignee",
        title: "Database engine",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "db_engine",
                prompt: "Which database should we target?",
                required: true,
                answerMode: "single_select",
                options: [
                  { id: "pg", label: "PostgreSQL", recommended: true },
                  { id: "sqlite", label: "SQLite" },
                ],
                customAnswer: { enabled: true, label: "Other…" },
              },
            ],
          },
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await ctx.service.processPendingPublications();
    const [q05Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${q05.id}:${ctx.endpoint.id}`),
        ),
      );
    const q05Controls = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, ctx.endpoint.id),
          eq(chatActions.kind, "telegram_card_control"),
        ),
      );
    const otherAction = q05Controls.find(
      (a) => a.payload.interactionId === q05.id && a.payload.control === "custom_answer",
    );
    expect(otherAction).toBeTruthy();
    await ctx.sendAction(otherAction!.providerActionId, q05Pub!.providerMessageId!);
    const [q05PromptAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, ctx.endpoint.id),
          eq(chatActions.kind, "telegram_reply_prompt"),
        ),
      );
    expect(q05PromptAction).toBeTruthy();
    const q05PromptMessageId = q05PromptAction!.providerActionId.replace(
      /^telegram_reply_prompt:/,
      "",
    );
    expect(q05PromptMessageId).not.toBe(q05Pub!.providerMessageId);
    ctx.wakeup.mockClear();
    await ctx.replyToCard(q05PromptMessageId, "DuckDB", 40);
    await ctx.service.processPendingPublications();
    const [q05Resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q05.id));
    expect(q05Resolved?.status).toBe("answered");
    expect(q05Resolved?.result).toMatchObject({
      answers: [{ questionId: "db_engine", otherText: "DuckDB" }],
    });
    expect(ctx.wakeup).toHaveBeenCalledTimes(1);

    // --- Q08: checkbox confirmation ---
    const q08 = await issueThreadInteractionService(db).create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "request_checkbox_confirmation",
        continuationPolicy: "wake_assignee",
        title: "Archive candidates",
        payload: {
          version: 1,
          prompt: "Select items to archive.",
          minSelected: 1,
          options: [
            { id: "item_a", label: "Old thread A" },
            { id: "item_b", label: "Old thread B" },
          ],
          defaultSelectedOptionIds: ["item_a"],
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await ctx.service.processPendingPublications();
    const [q08Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${q08.id}:${ctx.endpoint.id}`),
        ),
      );
    expect(q08Pub?.state).toBe("published");
    const q08Actions = (
      await db.select().from(chatActions).where(eq(chatActions.endpointId, ctx.endpoint.id))
    ).filter((a) => a.payload.interactionId === q08.id);
    const q08SelectionOptions = q08Pub?.payload.card?.selection?.options ?? [];
    const itemBToken = q08SelectionOptions.find((o) => o.label === "Old thread B")?.actionId;
    const toggleB = q08Actions.find(
      (a) => a.kind === "telegram_card_control" && a.providerActionId === itemBToken,
    );
    const saveChecklist = q08Actions.find(
      (a) => a.kind === "confirmation_response" && a.payload.decision === "accept",
    );
    expect(toggleB).toBeTruthy();
    expect(saveChecklist).toBeTruthy();
    await ctx.sendAction(toggleB!.providerActionId, q08Pub!.providerMessageId!);
    ctx.wakeup.mockClear();
    await ctx.sendAction(saveChecklist!.providerActionId, q08Pub!.providerMessageId!);
    await ctx.service.processPendingPublications();
    const [q08Resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q08.id));
    expect(q08Resolved?.status).toBe("accepted");
    expect(q08Resolved?.result).toMatchObject({
      outcome: "accepted",
      selectedOptionIds: ["item_a", "item_b"],
    });
    await vi.waitFor(() => {
      expect(ctx.wakeup).toHaveBeenCalledTimes(1);
    });

    // --- Q09: item_verdicts handoff card (must publish, not silently omit) ---
    const prevPublicUrl = process.env.PAPERCLIP_PUBLIC_URL;
    process.env.PAPERCLIP_PUBLIC_URL = "https://paperclip.example";
    try {
      const q09 = await issueThreadInteractionService(db).create(
        { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
        {
          kind: "request_item_verdicts",
          continuationPolicy: "wake_assignee",
          title: "Review audit items",
          payload: {
            version: 1,
            prompt: "Approve or reject each proposed change.",
            items: [
              {
                id: "verdict_1",
                label: "Drop unused index",
              },
            ],
            verdicts: ["approve", "reject"],
            requireReasonOn: ["reject"],
          },
        },
        { agentId: ctx.fixture.assignedAgentId },
      );
      await ctx.service.processPendingPublications();
      const [q09Pub] = await db
        .select()
        .from(chatPublications)
        .where(
          and(
            eq(chatPublications.endpointId, ctx.endpoint.id),
            eq(chatPublications.idempotencyKey, `interaction:${q09.id}:${ctx.endpoint.id}`),
          ),
        );
      expect(q09Pub?.state).toBe("published");
      expect(q09Pub?.payload.card?.actions?.some((a) => a.type === "link")).toBe(true);
    } finally {
      if (prevPublicUrl === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
      else process.env.PAPERCLIP_PUBLIC_URL = prevPublicUrl;
    }

    // --- Q10: suggest_tasks multi-proposal ---
    const q10 = await issueThreadInteractionService(db).create(
      { id: ctx.conversation.issueId, companyId: ctx.fixture.companyId },
      {
        kind: "suggest_tasks",
        continuationPolicy: "none",
        title: "Follow-up tasks",
        payload: {
          version: 1,
          tasks: [
            {
              clientKey: "t1",
              title: "Add Telegram metrics dashboard",
              description: "Track delivery latency.",
            },
            {
              clientKey: "t2",
              title: "Document Telegram forum topics",
              description: "Explain supergroup forum setup.",
            },
          ],
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await ctx.service.processPendingPublications();
    const [q10Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${q10.id}:${ctx.endpoint.id}`),
        ),
      );
    expect(q10Pub?.state).toBe("published");
    const q10Actions = (
      await db.select().from(chatActions).where(eq(chatActions.endpointId, ctx.endpoint.id))
    ).filter((a) => a.payload.interactionId === q10.id);
    const q10SelectionOptions = q10Pub?.payload.card?.selection?.options ?? [];
    const t1Token = q10SelectionOptions.find((o) =>
      o.label.includes("Add Telegram metrics dashboard"),
    )?.actionId;
    const toggleT1 = q10Actions.find(
      (a) => a.kind === "telegram_card_control" && a.providerActionId === t1Token,
    );
    const createSelected = q10Actions.find(
      (a) => a.kind === "confirmation_response" && a.payload.decision === "accept",
    );
    expect(toggleT1).toBeTruthy();
    expect(createSelected).toBeTruthy();
    // Clicking Create selected with nothing toggled keeps interaction pending.
    await ctx.sendAction(createSelected!.providerActionId, q10Pub!.providerMessageId!);
    const [q10StillPending] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q10.id));
    expect(q10StillPending?.status).toBe("pending");

    // Toggle task #1 and click Create selected.
    await ctx.sendAction(toggleT1!.providerActionId, q10Pub!.providerMessageId!);
    await ctx.sendAction(createSelected!.providerActionId, q10Pub!.providerMessageId!);
    await ctx.service.processPendingPublications();
    const [q10Resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q10.id));
    expect(q10Resolved?.status).toBe("accepted");
    const createdIssues = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, ctx.fixture.companyId),
          eq(issues.title, "Add Telegram metrics dashboard"),
        ),
      );
    expect(createdIssues).toHaveLength(1);

    // --- Q11: connection_intent (Review link + Not now decline) ---
    const [q11] = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: ctx.fixture.companyId,
        issueId: ctx.conversation.issueId,
        createdByAgentId: ctx.fixture.assignedAgentId,
        addresseeUserId: ctx.linkedUserId,
        kind: "connection_intent",
        status: "pending",
        title: "Connect GitHub",
        continuationPolicy: "wake_assignee",
        effectiveResolverPolicy: "human_only",
        payload: {
          version: 1,
          serviceSlug: "github",
          serviceName: "GitHub",
          requestingAgentId: ctx.fixture.assignedAgentId,
          requestingAgentName: "Agent",
          phase: "requested",
        },
      })
      .returning();
    const prevPublicUrlQ11 = process.env.PAPERCLIP_PUBLIC_URL;
    process.env.PAPERCLIP_PUBLIC_URL = "https://paperclip.example";
    try {
      await enqueueIssueInteractionChatPublications(
        db,
        q11! as unknown as Parameters<typeof enqueueIssueInteractionChatPublications>[1],
      );
    } finally {
      if (prevPublicUrlQ11 === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
      else process.env.PAPERCLIP_PUBLIC_URL = prevPublicUrlQ11;
    }
    await ctx.service.processPendingPublications();
    const [q11Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${q11!.id}:${ctx.endpoint.id}`),
        ),
      );
    expect(q11Pub?.state).toBe("published");
    expect(q11Pub?.payload.card?.actions?.some((a) => a.type === "link")).toBe(true);
    const q11Actions = (
      await db.select().from(chatActions).where(eq(chatActions.endpointId, ctx.endpoint.id))
    ).filter((a) => a.payload.interactionId === q11!.id);
    const declineAction = q11Actions.find(
      (a) => a.kind === "confirmation_response" && a.payload.decision === "reject",
    );
    expect(declineAction).toBeTruthy();
    ctx.wakeup.mockClear();
    await ctx.sendAction(declineAction!.providerActionId, q11Pub!.providerMessageId!);
    await ctx.service.processPendingPublications();
    const [q11Resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q11!.id));
    expect(q11Resolved?.status).toBe("rejected");
    const [q11ResolutionPub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(
            chatPublications.idempotencyKey,
            `interaction-resolution:${q11!.id}:${ctx.endpoint.id}`,
          ),
        ),
      );
    expect(q11ResolutionPub?.state).toBe("published");
    expect(q11ResolutionPub?.payload.card?.body).toContain(
      "Declined: GitHub. No access was granted.",
    );
  });

  it("resolves Telegram card and Other-prompt replies when multiple active generations share a migrated thread", async () => {
    const ctx = await seedLinkedTelegramConversation();

    // Simulate a supergroup migration that leaves an older generation
    // (ctx.conversation, inserted first) marked active alongside a newer
    // generation on the same externalThreadId.
    const [newerIssue] = await db
      .insert(issues)
      .values({
        companyId: ctx.fixture.companyId,
        title: "Migrated supergroup generation 2",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: ctx.fixture.assignedAgentId,
      })
      .returning();
    expect(newerIssue).toBeTruthy();
    const [newerConversation] = await db
      .insert(chatConversations)
      .values({
        companyId: ctx.fixture.companyId,
        endpointId: ctx.endpoint.id,
        resourceId: ctx.conversation.resourceId,
        issueId: newerIssue!.id,
        externalConversationId: ctx.conversation.externalConversationId,
        externalThreadId: ctx.conversation.externalThreadId,
        sessionGeneration: ctx.conversation.sessionGeneration + 1,
        isDirectMessage: ctx.conversation.isDirectMessage,
        externalLabel: ctx.conversation.externalLabel,
        state: "active",
      })
      .returning();
    expect(newerConversation).toBeTruthy();

    // 1) Reply directly to a Q01 question card bound to the newer generation.
    const q01 = await issueThreadInteractionService(db).create(
      { id: newerIssue!.id, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        continuationPolicy: "wake_assignee",
        title: "Post-migration note",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "note",
                prompt: "What should we include in the release summary?",
                required: true,
                answerMode: "text",
              },
            ],
          },
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await ctx.service.processPendingPublications();
    const [q01Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${q01.id}:${ctx.endpoint.id}`),
        ),
      );
    expect(q01Pub?.state).toBe("published");
    expect(q01Pub?.conversationId).toBe(newerConversation!.id);

    ctx.wakeup.mockClear();
    await ctx.replyToCard(q01Pub!.providerMessageId!, "Include Telegram parity", 51);
    await ctx.service.processPendingPublications();

    const [q01Resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q01.id));
    expect(q01Resolved?.status).toBe("answered");
    expect(q01Resolved?.result).toMatchObject({
      answers: [{ questionId: "note", otherText: "Include Telegram parity" }],
    });
    expect(ctx.wakeup).toHaveBeenCalledTimes(1);

    // 2) Reply to a Q05 "Other…" prompt bound to the newer generation.
    const q05 = await issueThreadInteractionService(db).create(
      { id: newerIssue!.id, companyId: ctx.fixture.companyId },
      {
        kind: "ask_user_questions",
        continuationPolicy: "wake_assignee",
        title: "Post-migration target",
        payload: {
          version: 1,
          questionSet: {
            schema: "paperclip.question_set.v1",
            questions: [
              {
                id: "target",
                prompt: "Which target should we deploy?",
                required: true,
                answerMode: "single_select",
                options: [{ id: "staging", label: "Staging" }],
                customAnswer: { enabled: true, label: "Other…" },
              },
            ],
          },
        },
      },
      { agentId: ctx.fixture.assignedAgentId },
    );
    await ctx.service.processPendingPublications();
    const [q05Pub] = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.endpointId, ctx.endpoint.id),
          eq(chatPublications.idempotencyKey, `interaction:${q05.id}:${ctx.endpoint.id}`),
        ),
      );
    expect(q05Pub?.state).toBe("published");
    expect(q05Pub?.conversationId).toBe(newerConversation!.id);

    const q05Controls = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, ctx.endpoint.id),
          eq(chatActions.kind, "telegram_card_control"),
        ),
      );
    const otherAction = q05Controls.find(
      (a) => a.payload.interactionId === q05.id && a.payload.control === "custom_answer",
    );
    expect(otherAction).toBeTruthy();
    await ctx.sendAction(otherAction!.providerActionId, q05Pub!.providerMessageId!);

    const [promptAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, ctx.endpoint.id),
          eq(chatActions.kind, "telegram_reply_prompt"),
        ),
      );
    expect(promptAction).toBeTruthy();
    const promptMessageId = promptAction!.providerActionId.replace(
      /^telegram_reply_prompt:/,
      "",
    );

    ctx.wakeup.mockClear();
    await ctx.replyToCard(promptMessageId, "Canary cluster", 52);
    await ctx.service.processPendingPublications();

    const [q05Resolved] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, q05.id));
    expect(q05Resolved?.status).toBe("answered");
    expect(q05Resolved?.result).toMatchObject({
      answers: [{ questionId: "target", otherText: "Canary cluster" }],
    });
    expect(ctx.wakeup).toHaveBeenCalledTimes(1);
  });
});
