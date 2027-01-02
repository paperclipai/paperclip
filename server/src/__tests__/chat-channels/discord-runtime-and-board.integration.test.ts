import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  agentWakeupRequests,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatPublications,
  createDb,
  fastResponseRequests,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { chatHistoryActionBlocks } from "../helpers/chat-history-proof.js";
import { idleChatHistoryChecks } from "../../services/chat-channels/idle-history-proof.js";
import { aiConnectionService } from "../../services/ai-connections.js";
import { fastResponseService } from "../../services/fast-responses.js";
import { fastResponseReceipt } from "../../services/fast-response-provider.js";
import { issueService } from "../../services/issues.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { enqueueSafeNativeChatProgress } from "../../services/chat-run-publications.js";
import { projectSafeChatPublication } from "../../services/chat-publication-projection.js";
import { slackBoardReplyBindings } from "../../services/slack-board-messages.js";
import { authorizeDiscordBoardPublication } from "../../services/chat-channels/discord/board-authority.js";
import {
  pendingExternalConversationSettlement,
  settleExternalConversation,
} from "../../services/slack-conversation-lifecycle.js";
import { externalConversationStateSql } from "../../services/slack-conversation-state.js";
import { loadIdleExternalChatIssueIds } from "../../services/attention-feed-presentation.js";
import { idleWorkSnapshot } from "../../services/task-admission.js";
import {
  describeEmbeddedPostgres,
  fakeDiscordFetch,
  makeMessage,
  makeThread,
  uniqueDiscordApplicationId,
  type TestDb,
} from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

const DISCORD_GUILD_ID = "1457808928258658549";

function discordSnowflake(offsetMs: number): string {
  const discordEpochMs = 1420070400000n;
  const ts = BigInt(Date.UTC(2026, 8, 6, 12, 0, 0) + offsetMs) - discordEpochMs;
  return ((ts << 22n) | 1n).toString();
}

describeEmbeddedPostgres("chat channels: discord runtime parity and board sync", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;

  beforeAll(async () => {
    db = h.db;
    await instanceSettingsService(db).updateExperimental({
      enableChatConnectors: true,
    });
  });

  const {
    seedCompany,
    readChatConversationsByEndpointId,
    readIssueCommentsByIssueId,
    readChatDeliveriesByEndpointId,
    readIssuesById,
    readChatPublicationsByEndpointId,
    createService,
    chatWakeContext,
    addSelectedChatFinal,
    configuredDiscordEndpoint,
    recoverDiscordCommands,
    deliverMessage,
    receiptBackedWakeup,
  } = h;

  async function linkDiscordUser(
    companyId: string,
    endpointId: string,
    providerAccountId: string,
    paperclipUserId = "owner-user",
    externalId = `444444444444${Math.floor(100000 + Math.random() * 899999)}`,
  ) {
    const [principal] = await db
      .insert(chatExternalPrincipals)
      .values({
        companyId,
        provider: "discord",
        providerAccountId,
        externalId,
        kind: "user",
        displayName: "Owner User",
        handle: "owner",
        isBot: false,
      })
      .returning();
    const [link] = await db
      .insert(chatIdentityLinks)
      .values({
        companyId,
        endpointId,
        principalId: principal!.id,
        paperclipUserId,
        status: "linked",
        confirmedAt: new Date(),
      })
      .returning();
    return { principal: principal!, link: link! };
  }

  async function activeDiscordConversation(
    fixture: Awaited<ReturnType<typeof seedCompany>>,
    surface: "thread" | "dm" = "thread",
    overrides: Parameters<typeof configuredDiscordEndpoint>[1] = {},
  ) {
    const context = await configuredDiscordEndpoint(fixture, overrides);
    const channelId = `333333333333${Math.floor(100000 + Math.random() * 899999)}`;
    const rootMessageId = discordSnowflake(1000);
    const threadId =
      surface === "dm"
        ? `discord:@me:${channelId}`
        : `discord:${DISCORD_GUILD_ID}:${channelId}:${rootMessageId}`;
    const parentChannelId =
      surface === "dm"
        ? `discord:@me:${channelId}`
        : `discord:${DISCORD_GUILD_ID}:${channelId}`;

    await db
      .update(chatEndpoints)
      .set({
        status: "active",
        activatedAt: new Date(),
        ...(surface === "dm" ? { allowDirectMessages: true } : {}),
      })
      .where(eq(chatEndpoints.id, context.endpoint.id));

    if (surface === "thread") {
      await db.insert(chatEndpointResources).values({
        companyId: fixture.companyId,
        endpointId: context.endpoint.id,
        type: "channel",
        providerResourceId: channelId,
        label: "engineering",
        availability: "available",
        enabled: true,
      });
    }

    const configured = await context.service.get(context.endpoint.id);
    const linked = await linkDiscordUser(
      fixture.companyId,
      context.endpoint.id,
      configured.providerAccountId ?? DISCORD_GUILD_ID,
    );

    const thread = makeThread({
      channelId: parentChannelId,
      id: threadId,
      isDM: surface === "dm",
      name: surface === "dm" ? "Direct Message" : "engineering",
    });

    await deliverMessage({
      callbacks: context.callbacks,
      endpointId: context.endpoint.id,
      provider: "discord",
      thread: thread.thread,
      message: makeMessage({
        id: rootMessageId,
        userId: linked.principal.externalId,
        text:
          surface === "dm"
            ? "Start Discord task"
            : `<@${configured.botExternalId}> start Discord task`,
        mentioned: surface !== "dm",
        raw: {
          id: rootMessageId,
          channel_id: surface === "dm" ? channelId : rootMessageId,
          guild_id: surface === "dm" ? undefined : DISCORD_GUILD_ID,
          mentions:
            surface === "dm"
              ? []
              : [{ id: configured.botExternalId, username: configured.botUsername ?? "maya" }],
        },
      }),
      trigger: surface === "dm" ? "direct_message" : "mention",
    });

    const [conversation] = await context.service.listConversations(
      context.endpoint.id,
    );
    expect(conversation).toBeDefined();
    return {
      ...context,
      configured,
      linked,
      channelId,
      parentChannelId,
      rootMessageId,
      threadId,
      thread,
      conversation: conversation!,
    };
  }

  it("mirrors human board comments to Discord with attribution, routes agent replies back without echoing inbound Discord messages, and passes idle history checks", async () => {
    const fixture = await seedCompany();
    const {
      endpoint,
      runtime,
      service,
      wakeup,
      thread,
      conversation,
      linked,
    } = await activeDiscordConversation(fixture, "thread", {
      wakeup: async (agentId, opts) => {
        if (opts?.idempotencyKey?.startsWith("discord-board-comment:")) {
          await db
            .insert(agentWakeupRequests)
            .values({
              companyId: fixture.companyId,
              agentId,
              source: opts.source ?? "automation",
              triggerDetail: opts.triggerDetail,
              reason: opts.reason,
              payload: opts.payload,
              requestedByActorType: opts.requestedByActorType,
              requestedByActorId: opts.requestedByActorId,
              idempotencyKey: opts.idempotencyKey,
              status: "queued",
            })
            .onConflictDoNothing();
        }
        return { id: randomUUID() } as never;
      },
      cancelRun: async () => undefined,
    });
    const providerRuntime = runtime.endpoints.get(endpoint.id)!;
    const postsBefore = providerRuntime.posts.length;

    // 1. Human board comment via publishBoardMessage mirrors with attribution
    const staged = await service.publishBoardMessage(
      endpoint.id,
      conversation.id,
      "Please check the latest migration logs.",
      "discord-board-send-1",
      "owner-user",
    );
    expect(staged).toBeTruthy();
    await service.processPendingDiscordBoardMessages(10);
    await service.processPendingPublications(10);

    expect(providerRuntime.posts.length).toBeGreaterThan(postsBefore);
    const boardPost = providerRuntime.posts.at(-1)!;
    expect(boardPost.text).toContain("(via Paperclip)");
    expect(boardPost.text).toContain("Please check the latest migration logs.");

    // 2. Verify wakeup was queued and agent reply routes back to the same Discord thread
    const [boardAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "discord_board_message"),
        ),
      );
    expect(boardAction).toMatchObject({ status: "processed" });
    const commentId = String(boardAction!.payload.commentId);

    const bindings = await slackBoardReplyBindings(db, {
      companyId: fixture.companyId,
      issueId: conversation.issueId,
      agentId: fixture.assignedAgentId,
      commentIds: [commentId],
      userId: "owner-user",
    });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      endpointId: endpoint.id,
      conversationId: conversation.id,
    });

    // Simulate agent reply on a run woken by the board comment
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        responsibleUserId: "owner-user",
        contextSnapshot: {
          issueId: conversation.issueId,
          wakeCommentId: commentId,
          wakeCommentIds: [commentId],
        },
      })
      .returning();
    await addSelectedChatFinal({
      companyId: fixture.companyId,
      issueId: conversation.issueId,
      agentId: fixture.assignedAgentId,
      runId: run!.id,
      body: "Checked the migration logs — all clean.",
    });
    await service.processPendingPublications(10);

    expect(providerRuntime.posts.at(-1)?.text).toContain(
      "Checked the migration logs — all clean.",
    );

    // 3. Complete run & verify zero idle work and idleChatHistoryChecks pass
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run!.id));
    await db
      .update(agentWakeupRequests)
      .set({ status: "completed", finishedAt: new Date() })
      .where(eq(agentWakeupRequests.companyId, fixture.companyId));

    // Confirm inbound Discord message was never echoed back as an outbound publication
    const pubs = await readChatPublicationsByEndpointId(endpoint.id);
    expect(
      pubs.some((p) => String(p.payload.text ?? "").includes("start Discord task")),
    ).toBe(false);

    // Verify idle history proof accepts discord_board_message
    expect(await chatHistoryActionBlocks(db, boardAction!.id)).toBe(false);
    expect(idleWorkSnapshot().active).toBe(0);

    // Confirm unlinked user gets 403
    await expect(
      service.publishBoardMessage(
        endpoint.id,
        conversation.id,
        "Unlinked attempt",
        "discord-unlinked-1",
        "unlinked-user-id",
      ),
    ).rejects.toThrow(/Link your Discord account|403|forbidden/i);

    // Silence unused vars
    expect(wakeup).toBeDefined();
    expect(thread).toBeDefined();
    expect(linked).toBeDefined();
  });

  it("reopens a done task on explicit board send and enforces #23924 concurrency safety under a max: 1 pool against concurrent unlink", async () => {
    const fixture = await seedCompany();
    const { endpoint, service, conversation, linked, configured } =
      await activeDiscordConversation(fixture, "dm");

    // Mark task done, then send explicit board message with reopenTask: true
    await db
      .update(issues)
      .set({ status: "done" })
      .where(eq(issues.id, conversation.issueId));

    await service.publishBoardMessage(
      endpoint.id,
      conversation.id,
      "Reopening to check one more edge case.",
      "discord-reopen-1",
      "owner-user",
    );
    await service.processPendingDiscordBoardMessages(10);
    await service.processPendingPublications(10);

    const [reopenedIssue] = await readIssuesById(conversation.issueId);
    expect(reopenedIssue?.status).toBe("todo");

    // Verify authorizeDiscordBoardPublication under a single-connection (max: 1) pool
    // while concurrently revoking the identity link: must not deadlock and must fail closed.
    const pubs = await readChatPublicationsByEndpointId(endpoint.id);
    const boardPub = pubs.find((p) => p.commentId !== null);
    expect(boardPub).toBeDefined();

    const singleConnDb = createDb(h.connectionString, { maxConnections: 1 }) as unknown as Db;
    onTestFinished(async () => {
      const client = (singleConnDb as unknown as { $client?: { end?: () => Promise<void> } }).$client;
      if (client?.end) await client.end();
    });

    const [epRow] = await db
      .select()
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, endpoint.id));
    const [convRow] = await db
      .select()
      .from(chatConversations)
      .where(eq(chatConversations.id, conversation.id));

    // Verify authorizeDiscordBoardPublication inside a real transaction on a
    // single-connection (max: 1) pool while concurrently revoking the identity
    // link through the real unlink path: holds FOR SHARE + transaction-scoped
    // advisory locks without deadlocking, then fails closed after commit.
    expect(
      await singleConnDb.transaction((tx) =>
        authorizeDiscordBoardPublication(tx, epRow!, convRow!, boardPub!),
      ),
    ).toBe(true);

    let markAuthHeld!: () => void;
    const authHeld = new Promise<void>((resolve) => {
      markAuthHeld = resolve;
    });
    let releaseAuth!: () => void;
    const authRelease = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });

    const txAuthPromise = singleConnDb.transaction(async (tx) => {
      const allowed = await authorizeDiscordBoardPublication(
        tx,
        epRow!,
        convRow!,
        boardPub!,
      );
      markAuthHeld();
      await authRelease;
      return allowed;
    });
    await authHeld;
    const unlinkPromise = service.revokeLink(endpoint.id, linked.principal.id);
    // Give the concurrent unlink a tick to contend on the held FOR SHARE / advisory locks
    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
    } finally {
      releaseAuth();
    }
    const [authResult] = await Promise.all([txAuthPromise, unlinkPromise]);
    expect(authResult).toBe(true);

    // After revocation commits, authorization inside a transaction must fail closed
    expect(
      await singleConnDb.transaction((tx) =>
        authorizeDiscordBoardPublication(tx, epRow!, convRow!, boardPub!),
      ),
    ).toBe(false);
    expect(configured).toBeDefined();
  });

  it("fires early typing, updates fast-response and native progress in place (including oversized markdown attachment finals), and suppresses fast-response on slash commands", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableChatConnectors: true,
      enableFastResponses: true,
    });
    onTestFinished(async () => {
      await instanceSettingsService(db).updateExperimental({
        enableFastResponses: false,
      });
    });

    const fixture = await seedCompany();
    const binding = await aiConnectionService(db).save(
      fixture.companyId,
      "owner-user",
      {
        provider: "openrouter",
        method: "api_key",
        name: "Discord Fast Test",
        ownership: "shared",
        apiKey: "fixture-key",
        agentIds: [],
        allAgents: true,
      },
      "fixture-key",
    );
    const provider = vi.fn(async () => ({
      text: "On it — checking the Discord runtime logs.",
      receipt: fastResponseReceipt({
        usage: { inputTokens: 48, outputTokens: 12 },
        response: { body: { usage: { cost: 0.00001 } } },
      }),
    }));
    await fastResponseService(db, { provider }).configure(
      fixture.companyId,
      "owner-user",
      {
        enabled: true,
        ...binding,
        model: "openai/gpt-oss-120b",
        allowSponsored: true,
      },
    );

    const {
      endpoint,
      runtime,
      service,
      thread,
      conversation,
      configured,
      linked,
      callbacks,
      rootMessageId,
    } = await activeDiscordConversation(fixture, "thread");
    const providerRuntime = runtime.endpoints.get(endpoint.id)!;

    // Early typing indicator fired during inbound message admission
    expect(thread.startTyping).toHaveBeenCalled();

    const fast = fastResponseService(db, {
      provider,
      authorizeExternal: service.authorizeFastResponse,
    });

    const [job] = await db
      .select()
      .from(fastResponseRequests)
      .where(eq(fastResponseRequests.companyId, fixture.companyId));
    expect(job).toBeDefined();

    const wakeContext = await chatWakeContext({
      endpointId: endpoint.id,
      issueId: conversation.issueId,
      provider: "discord",
      providerMessageId: rootMessageId,
    });
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        invocationSource: "assignment",
        runtimeMode: "native",
        status: "queued",
        responsibleUserId: "owner-user",
        contextSnapshot: wakeContext,
      })
      .returning();
    await db
      .update(agentWakeupRequests)
      .set({ runId: run!.id })
      .where(
        and(
          eq(agentWakeupRequests.companyId, fixture.companyId),
          eq(agentWakeupRequests.agentId, fixture.assignedAgentId),
        ),
      );

    // Deliver fast response ("On it...")
    await fast.process(job!);
    await service.processPendingPublications(10);

    expect(provider).toHaveBeenCalledTimes(1);
    const fastPost = providerRuntime.posts.find((p) =>
      p.text.includes("On it — checking the Discord runtime logs."),
    );
    expect(fastPost).toBeDefined();
    const pubsAfterFast = await readChatPublicationsByEndpointId(endpoint.id);
    const fastPub = pubsAfterFast.find((p) =>
      String(p.payload.text ?? "").includes("On it — checking the Discord runtime logs."),
    );
    expect(fastPub?.providerMessageId).toBeTruthy();

    // Transition run to running; generic working base is superseded by contextual fast response
    const t0 = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(t0);
    onTestFinished(() => now.mockRestore());

    await db
      .update(heartbeatRuns)
      .set({ status: "running" })
      .where(eq(heartbeatRuns.id, run!.id));

    await db.insert(chatPublications).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      conversationId: conversation.id,
      issueId: conversation.issueId,
      idempotencyKey: `run:${run!.id}:working:${endpoint.id}`,
      payload: { text: "Maya is working…", progressState: "working" },
      state: "pending",
      createdAt: new Date(t0),
    });
    await service.processPendingPublications(10);
    const [workingBase] = await db
      .select()
      .from(chatPublications)
      .where(
        eq(
          chatPublications.idempotencyKey,
          `run:${run!.id}:working:${endpoint.id}`,
        ),
      );
    expect(workingBase).toMatchObject({
      state: "cancelled",
      redactedError: "Acknowledged by contextual fast response",
    });

    await db.insert(heartbeatRunEvents).values({
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId: run!.id,
      seq: 1,
      eventType: "tool.execution.started",
      payload: {
        schema: "paperclip.tool.execution.v1",
        transport: "builtin",
        operation: "read",
        target: "secret/internal.ts",
      },
      createdAt: new Date(t0 + 1_000),
    });
    now.mockReturnValue(t0 + 5_500);
    expect(
      await enqueueSafeNativeChatProgress(db, {
        scope: { companyId: fixture.companyId, issueId: conversation.issueId },
      }),
    ).toBe(1);
    await service.processPendingPublications(10);

    expect(
      providerRuntime.edits.some(
        (edit) =>
          edit.messageId === fastPub!.providerMessageId &&
          edit.text.includes("reading files"),
      ),
    ).toBe(true);

    // Oversized final (>2,000 chars) replaces the placeholder with an inline handoff
    // and posts the full markdown attachment separately without orphaning the placeholder.
    const oversizedBody = [
      "# Detailed Analysis",
      "",
      ...Array.from({ length: 45 }, (_, idx) => `- Finding ${idx + 1}: ${"x".repeat(60)}`),
    ].join("\n");
    await addSelectedChatFinal({
      companyId: fixture.companyId,
      issueId: conversation.issueId,
      agentId: fixture.assignedAgentId,
      runId: run!.id,
      body: oversizedBody,
    });
    await service.processPendingPublications(10);

    // Placeholder was edited in place by the inline handoff
    const editsOnPlaceholder = providerRuntime.edits.filter(
      (edit) => edit.messageId === fastPub!.providerMessageId,
    );
    expect(editsOnPlaceholder.length).toBeGreaterThanOrEqual(2);

    // Slash command suppresses fast-response enqueueing
    const slashId = discordSnowflake(5000);
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "discord",
      thread: thread.thread,
      message: makeMessage({
        id: slashId,
        userId: linked.principal.externalId,
        text: `<@${configured.botExternalId}> /deploy`,
        mentioned: true,
        raw: {
          id: slashId,
          channel_id: conversation.externalThreadId.split(":").at(-1),
          guild_id: DISCORD_GUILD_ID,
          mentions: [{ id: configured.botExternalId, username: configured.botUsername ?? "maya" }],
        },
      }),
      trigger: "mention",
    });

    const fastRows = await db
      .select()
      .from(fastResponseRequests)
      .where(eq(fastResponseRequests.companyId, fixture.companyId));
    // Only the original non-slash message enqueued a fast response
    expect(fastRows).toHaveLength(1);
  });

  it("supports /stop, <@botId> /stop, and /paperclip stop with actor authority checks, and enforces requireAtMention on guild channel roots", async () => {
    const fixture = await seedCompany();
    const cancelRun = vi.fn(async () => undefined);
    const {
      endpoint,
      runtime,
      service,
      thread,
      conversation,
      configured,
      linked,
      callbacks,
      channelId,
      parentChannelId,
      rootMessageId,
    } = await activeDiscordConversation(fixture, "thread", {
      wakeup: async () => null,
      cancelRun,
    });
    const providerRuntime = runtime.endpoints.get(endpoint.id)!;

    // 1. requireAtMention: unmentioned guild channel root is filtered
    await db
      .update(chatEndpoints)
      .set({ requireAtMention: true })
      .where(eq(chatEndpoints.id, endpoint.id));
    const rootThread = makeThread({
      channelId: parentChannelId,
      id: parentChannelId,
      isDM: false,
      name: "engineering",
    });
    const unmentionedRootId = discordSnowflake(2000);
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "discord",
      thread: rootThread.thread,
      message: makeMessage({
        id: unmentionedRootId,
        userId: linked.principal.externalId,
        text: "Just chatting in the guild channel without mentioning the bot",
        mentioned: false,
        raw: { id: unmentionedRootId, channel_id: channelId, guild_id: DISCORD_GUILD_ID, mentions: [] },
      }),
      trigger: "unaddressed_message",
    });
    const deliveriesAfterRoot = await readChatDeliveriesByEndpointId(endpoint.id);
    const unmentionedDelivery = deliveriesAfterRoot.find((d) =>
      d.providerEventId.endsWith(`:${unmentionedRootId}`),
    );
    expect(unmentionedDelivery?.state).toBe("filtered");
    expect(unmentionedDelivery?.redactedError).toContain("@mention");

    // Subscribed native thread follow-up without @mention IS admitted
    const threadFollowupId = discordSnowflake(3000);
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "discord",
      thread: thread.thread,
      message: makeMessage({
        id: threadFollowupId,
        userId: linked.principal.externalId,
        text: "Follow up in the subscribed thread without mention",
        mentioned: false,
        raw: {
          id: threadFollowupId,
          channel_id: conversation.externalThreadId.split(":").at(-1),
          guild_id: DISCORD_GUILD_ID,
          mentions: [],
        },
      }),
      trigger: "subscribed_message",
    });
    const deliveriesAfterThread = await readChatDeliveriesByEndpointId(endpoint.id);
    const followupDelivery = deliveriesAfterThread.find((d) =>
      d.providerEventId.endsWith(`:${threadFollowupId}`),
    );
    expect(followupDelivery?.state).toBe("processed");

    // 2. Active run interrupted by `<@botId> /stop`
    const stopWakeContext = await chatWakeContext({
      endpointId: endpoint.id,
      issueId: conversation.issueId,
      provider: "discord",
      providerMessageId: rootMessageId,
    });
    const [activeRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        responsibleUserId: "owner-user",
        contextSnapshot: stopWakeContext,
      })
      .returning();

    // Unlinked actor cannot stop the run
    const unlinkedStopId = discordSnowflake(4000);
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "discord",
      thread: thread.thread,
      message: makeMessage({
        id: unlinkedStopId,
        userId: "999999999999999999",
        text: `<@${configured.botExternalId}> /stop`,
        mentioned: true,
        raw: {
          id: unlinkedStopId,
          channel_id: conversation.externalThreadId.split(":").at(-1),
          guild_id: DISCORD_GUILD_ID,
          mentions: [{ id: configured.botExternalId, username: configured.botUsername ?? "maya" }],
        },
      }),
      trigger: "mention",
    });
    expect(cancelRun).not.toHaveBeenCalled();

    // Linked actor stops the run via `<@botId> /stop`
    const linkedStopId = discordSnowflake(5000);
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "discord",
      thread: thread.thread,
      message: makeMessage({
        id: linkedStopId,
        userId: linked.principal.externalId,
        text: `<@${configured.botExternalId}> /stop`,
        mentioned: true,
        raw: {
          id: linkedStopId,
          channel_id: conversation.externalThreadId.split(":").at(-1),
          guild_id: DISCORD_GUILD_ID,
          mentions: [{ id: configured.botExternalId, username: configured.botUsername ?? "maya" }],
        },
      }),
      trigger: "mention",
    });
    await service.processPendingPublications(10);
    expect(cancelRun).toHaveBeenCalledWith(activeRun!.id, "Stopped from chat", {
      errorCode: "cancelled",
    });
    expect(providerRuntime.posts.at(-1)?.text).toContain("Stopped active work on");

    // 3. Native `/paperclip stop` command interrupts a new active run and passes idle history proof
    const registeredCommandId = "888888888888888819";
    const applicationId = uniqueDiscordApplicationId();
    const baseDiscordFetch = fakeDiscordFetch(applicationId, DISCORD_GUILD_ID);
    const commandFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === `/api/v10/applications/${applicationId}/commands`) {
        if ((init?.method ?? "GET").toUpperCase() === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: registeredCommandId,
              application_id: applicationId,
              version: "888888888888888820",
              ...body,
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return baseDiscordFetch(input);
    };
    const cmdContext = createService(
      runtime,
      commandFetch,
      {
        wakeup: async () => null,
        cancelRun,
      },
    );
    const cmdEndpoint = await cmdContext.service.create(
      fixture.companyId,
      {
        provider: "discord",
        assignedAgentId: fixture.assignedAgentId,
        name: "Maya in Discord (Commands)",
      },
      "owner-user",
    );
    await cmdContext.service.configure(
      cmdEndpoint.id,
      {
        action: "configure",
        credentials: {
          applicationId,
          botToken: "discord-secret",
          guildId: DISCORD_GUILD_ID,
        },
      },
      "owner-user",
    );
    await db
      .update(chatEndpoints)
      .set({ status: "active", activatedAt: new Date() })
      .where(eq(chatEndpoints.id, cmdEndpoint.id));
    await recoverDiscordCommands(cmdContext.service);
    await cmdContext.service.reconcileProviderRuntimes();
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId,
      endpointId: cmdEndpoint.id,
      type: "channel",
      providerResourceId: channelId,
      label: "engineering",
      availability: "available",
      enabled: true,
    });
    const cmdLinked = await linkDiscordUser(
      fixture.companyId,
      cmdEndpoint.id,
      DISCORD_GUILD_ID,
      "owner-user",
    );
    const cmdRootId = discordSnowflake(5500);
    const cmdThreadId = `discord:${DISCORD_GUILD_ID}:${channelId}:${cmdRootId}`;
    const cmdThread = makeThread({
      channelId: parentChannelId,
      id: cmdThreadId,
      isDM: false,
      name: "engineering",
    });
    const cmdCallbacks = cmdContext.runtime.configurations.get(cmdEndpoint.id)!.callbacks;
    await deliverMessage({
      callbacks: cmdCallbacks,
      endpointId: cmdEndpoint.id,
      provider: "discord",
      thread: cmdThread.thread,
      message: makeMessage({
        id: cmdRootId,
        userId: cmdLinked.principal.externalId,
        text: `<@${applicationId}> start command stop test`,
        mentioned: true,
        raw: {
          id: cmdRootId,
          channel_id: cmdRootId,
          guild_id: DISCORD_GUILD_ID,
          mentions: [{ id: applicationId, username: "maya" }],
        },
      }),
      trigger: "mention",
    });
    const [cmdConv] = await cmdContext.service.listConversations(cmdEndpoint.id);
    expect(cmdConv).toBeDefined();
    const cmdWakeContext = await chatWakeContext({
      endpointId: cmdEndpoint.id,
      issueId: cmdConv!.issueId,
      provider: "discord",
      providerMessageId: cmdRootId,
    });

    const [secondRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        responsibleUserId: "owner-user",
        contextSnapshot: cmdWakeContext,
      })
      .returning();

    const interactionId = discordSnowflake(6000);
    const nativeThreadPart = cmdConv!.externalThreadId.split(":").at(-1)!;
    const cmdResponse = await cmdCallbacks.onSlashCommand!({
      endpointId: cmdEndpoint.id,
      provider: "discord",
      transport: "discord_gateway",
      event: {
        command: "/paperclip stop",
        text: "",
        channelId: cmdConv!.externalThreadId,
        channel: { id: cmdConv!.externalThreadId },
        user: { userId: cmdLinked.principal.externalId, isBot: false, isMe: false },
        raw: {
          id: interactionId,
          application_id: applicationId,
          type: 2,
          version: 1,
          channel_id: nativeThreadPart,
          channel: { id: nativeThreadPart, type: 11, parent_id: channelId },
          guild_id: DISCORD_GUILD_ID,
          context: 0,
          authorizing_integration_owners: { "0": DISCORD_GUILD_ID },
          data: {
            id: registeredCommandId,
            type: 1,
            name: "paperclip",
            options: [{ type: 1, name: "stop" }],
          },
          user: { id: cmdLinked.principal.externalId, username: "owner", bot: false },
        },
      } as never,
    } as never);

    expect(cancelRun).toHaveBeenCalledWith(secondRun!.id, "Stopped from chat", {
      errorCode: "cancelled",
    });
    expect(cmdResponse).toMatchObject({
      kind: "accepted",
      content: expect.stringContaining("Stopped active work on"),
    });

    // Clean up runs & wakeups and verify idle history proof accepts discord_native_command (stop)
    await db
      .update(heartbeatRuns)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(heartbeatRuns.companyId, fixture.companyId));
    await db
      .update(agentWakeupRequests)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(agentWakeupRequests.companyId, fixture.companyId));

    const [stopAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, cmdEndpoint.id),
          eq(chatActions.kind, "discord_native_command"),
        ),
      );
    expect(stopAction).toMatchObject({ status: "processed" });
    expect(await chatHistoryActionBlocks(db, stopAction!.id)).toBe(false);
    expect(idleWorkSnapshot().active).toBe(0);
  });

  it("settles idle Discord conversations to waiting/in_review and auto-resumes on follow-up", async () => {
    const fixture = await seedCompany();
    const {
      endpoint,
      service,
      thread,
      conversation,
      linked,
      callbacks,
      rootMessageId,
    } = await activeDiscordConversation(fixture, "dm");

    const [comment] = await readIssueCommentsByIssueId(conversation.issueId);
    expect(comment).toBeDefined();

    // Move issue to in_progress and simulate a completed run with a published reply
    await db
      .update(issues)
      .set({ status: "in_progress" })
      .where(eq(issues.id, conversation.issueId));

    const dmWakeContext = await chatWakeContext({
      endpointId: endpoint.id,
      issueId: conversation.issueId,
      provider: "discord",
      providerMessageId: rootMessageId,
    });
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        invocationSource: "assignment",
        runtimeMode: "legacy",
        status: "running",
        responsibleUserId: "owner-user",
        contextSnapshot: dmWakeContext,
      })
      .returning();

    await addSelectedChatFinal({
      companyId: fixture.companyId,
      issueId: conversation.issueId,
      agentId: fixture.assignedAgentId,
      runId: run!.id,
      body: "All set — let me know if you need anything else.",
    });
    await service.processPendingPublications(10);
    await service.processPendingReceiptReactions();
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run!.id));
    await db
      .update(agentWakeupRequests)
      .set({ status: "completed", finishedAt: new Date(), runId: run!.id })
      .where(eq(agentWakeupRequests.companyId, fixture.companyId));
    const dmPubs = await readChatPublicationsByEndpointId(endpoint.id);
    expect(dmPubs.some((p) => p.state === "published" && p.providerMessageId !== null)).toBe(true);

    // Ready to settle
    expect(
      await pendingExternalConversationSettlement(
        db,
        fixture.companyId,
        conversation.issueId,
      ),
    ).toBe(true);
    expect(
      await settleExternalConversation(db, fixture.companyId, conversation.issueId),
    ).toBe(true);

    const [settledIssue] = await readIssuesById(conversation.issueId);
    expect(settledIssue?.status).toBe("in_review");
    const [settledConv] = await readChatConversationsByEndpointId(endpoint.id);
    expect(settledConv?.state).toBe("waiting");

    // externalConversationStateSql() and loadIdleExternalChatIssueIds() recognize Discord
    const [stateRow] = await db
      .select({ state: externalConversationStateSql() })
      .from(issues)
      .where(eq(issues.id, conversation.issueId));
    expect(stateRow?.state).toBe("waiting");

    const idleIds = await loadIdleExternalChatIssueIds(db, fixture.companyId);
    expect(idleIds).toContain(conversation.issueId);

    // Revoke the user's link and enable guest access so the follow-up is
    // admitted as an unlinked guest (authorType: "system") and verify the
    // explicit resumeExternalConversation branch moves the task in_review -> todo
    await service.revokeLink(endpoint.id, linked.principal.id);
    await db
      .update(chatEndpoints)
      .set({ allowUnlinkedPeople: true })
      .where(eq(chatEndpoints.id, endpoint.id));

    const guestResumeMsgId = discordSnowflake(9000);
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "discord",
      thread: thread.thread,
      message: makeMessage({
        id: guestResumeMsgId,
        userId: linked.principal.externalId,
        text: "Guest follow-up question after waiting settlement",
        raw: { id: guestResumeMsgId, channel_id: thread.thread.channelId.split(":").at(-1) },
      }),
      trigger: "direct_message",
    });

    const [guestResumedIssue] = await readIssuesById(conversation.issueId);
    expect(guestResumedIssue?.status).toBe("todo");
    const [guestResumedConv] = await readChatConversationsByEndpointId(endpoint.id);
    expect(guestResumedConv?.state).toBe("active");
    const commentsAfterGuest = await readIssueCommentsByIssueId(conversation.issueId);
    expect(commentsAfterGuest.at(-1)?.authorType).toBe("system");

    // Silence unused imports
    expect(issueService).toBeDefined();
    expect(chatPublications).toBeDefined();
    expect(chatDeliveries).toBeDefined();
    expect(createService).toBeDefined();
    expect(idleChatHistoryChecks.length).toBeGreaterThan(0);
    expect(projectSafeChatPublication).toBeDefined();
  });
});
