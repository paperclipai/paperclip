import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import request from "supertest";
import { and, asc, eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  agentWakeupRequests,
  assets,
  authUsers,
  chatActions,
  chatEndpointResources,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatPublications,
  companyMemberships,
  heartbeatRuns,
  issueAttachments,
  issues,
  issueTreeHolds,
} from "@paperclipai/db";
import { chatHistoryActionBlocks } from "../helpers/chat-history-proof.js";
import { resumeDeferredChatWake } from "../../services/durable-chat-wakeup.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { issueService } from "../../services/issues.js";
import {
  type TestDb,
  describeEmbeddedPostgres,
  makeMessage,
  makeThread,
  routesApp,
} from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

describeEmbeddedPostgres("chat channels: telegram board continuation", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(async () => {
    db = h.db;
    await instanceSettingsService(db).updateExperimental({
      enableChatConnectors: true,
      enableTelegramBot: true,
    });
  });

  const {
    seedCompany,
    configuredTelegramEndpoint,
    deliverMessage,
    qualifySetupRoundTrip,
    addSelectedChatFinal,
    readChatPublicationsByCommentId,
  } = h;

  async function seedLinkedOperator(
    companyId: string,
    endpointId: string,
    service: Awaited<ReturnType<typeof configuredTelegramEndpoint>>["service"],
    externalUserId: string,
    name = "Board Operator",
  ) {
    const userId = `telegram-board-user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name,
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "operator",
    });
    const [principal] = await db
      .select()
      .from(chatExternalPrincipals)
      .where(
        and(
          eq(chatExternalPrincipals.companyId, companyId),
          eq(chatExternalPrincipals.provider, "telegram"),
          eq(chatExternalPrincipals.externalId, externalUserId),
        ),
      );
    if (!principal) throw new Error(`Expected Telegram principal ${externalUserId}`);
    const linkIntent = await service.createLinkIntent(
      endpointId,
      principal.id,
      1_800,
      null,
    );
    const linkToken = new URL(linkIntent.confirmationUrl).searchParams.get("token");
    if (!linkToken) throw new Error("Telegram link token missing");
    await service.confirmIdentityLink(linkToken, userId, null);
    return { userId, principal };
  }

  async function seedUnlinkedOperator(companyId: string, name = "Unlinked Operator") {
    const userId = `telegram-unlinked-user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name,
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "operator",
    });
    return userId;
  }

  async function seedAttachment(companyId: string, issueId: string, filename = "report.txt") {
    const body = Buffer.from("report body");
    const assetId = randomUUID();
    await db.insert(assets).values({
      id: assetId,
      companyId,
      provider: "local",
      objectKey: `test/${assetId}/${filename}`,
      contentType: "text/plain",
      byteSize: body.byteLength,
      sha256: createHash("sha256").update(body).digest("hex"),
      originalFilename: filename,
    });
    const [attachment] = await db
      .insert(issueAttachments)
      .values({
        companyId,
        issueId,
        assetId,
      })
      .returning();
    return attachment!;
  }

  it("mirrors ordinary human Paperclip comments on Telegram DM, group, and forum-topic tasks with author attribution", async () => {
    const fixture = await seedCompany();
    const { callbacks, endpoint, service, runtime } = await configuredTelegramEndpoint(fixture);
    const externalUserId = "901234561";

    // 1. DM conversation
    const dm = makeThread({
      channelId: externalUserId,
      id: `telegram:${externalUserId}`,
      isDM: true,
      name: "Telegram DM",
    });
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: dm.thread,
      message: makeMessage({
        id: `${externalUserId}:1`,
        text: "Start DM task",
        userId: externalUserId,
      }),
      trigger: "direct_message",
    });
    await qualifySetupRoundTrip(service, endpoint.id, externalUserId);
    await service.test(endpoint.id);

    // 2. Group conversation + 3. Forum topic conversation (telegram:-100123:42)
    for (const [updateId, chatId, title] of [
      [101, -100999, "Ops Group"],
      [102, -100123, "Forum Supergroup"],
    ] as const) {
      await service.handleWebhook(
        endpoint.publicId,
        "telegram",
        new Request("https://paperclip.example/telegram", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            update_id: updateId,
            my_chat_member: {
              chat: { id: chatId, type: "supergroup", title },
              new_chat_member: { status: "member" },
            },
          }),
        }),
      );
    }
    const resources = await service.listResources(endpoint.id);
    await service.replaceResources(
      endpoint.id,
      resources.map((resource) => ({ id: resource.id, enabled: true })),
    );

    const updatedCallbacks = runtime.configurations.get(endpoint.id)?.callbacks ?? callbacks;
    const groupThread = makeThread({
      channelId: "-100999",
      id: "telegram:-100999",
      isDM: false,
      name: "Ops Group",
    });
    await deliverMessage({
      callbacks: updatedCallbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: groupThread.thread,
      message: makeMessage({
        id: "-100999:1",
        text: "@paperclip_bot check group task",
        userId: externalUserId,
        mentioned: true,
      }),
      trigger: "mention",
    });

    const forumThread = makeThread({
      channelId: "-100123",
      id: "telegram:-100123:42",
      isDM: false,
      name: "Forum Topic 42",
    });
    await deliverMessage({
      callbacks: updatedCallbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: forumThread.thread,
      message: makeMessage({
        id: "-100123:42:1",
        text: "@paperclip_bot check forum topic",
        userId: externalUserId,
        mentioned: true,
      }),
      trigger: "mention",
    });

    const { userId } = await seedLinkedOperator(
      fixture.companyId,
      endpoint.id,
      service,
      externalUserId,
      "Alice Operator",
    );

    const conversations = await service.listConversations(endpoint.id);
    const dmConv = conversations.find((c) => c.externalThreadId === `telegram:${externalUserId}`);
    const groupConv = conversations.find((c) => c.externalThreadId === "telegram:-100999");
    const forumConv = conversations.find((c) => c.externalThreadId === "telegram:-100123:42");
    expect(dmConv).toBeTruthy();
    expect(groupConv).toBeTruthy();
    expect(forumConv).toBeTruthy();

    for (const [label, conv] of [
      ["DM", dmConv!],
      ["Group", groupConv!],
      ["Forum", forumConv!],
    ] as const) {
      const comment = await issueService(db).addComment(
        conv.issueId,
        `Update from Paperclip for ${label}`,
        { userId },
        { authorType: "user", mirrorToSlack: true },
      );
      await service.processPendingPublications();
      const pubs = await readChatPublicationsByCommentId(comment.id);
      expect(pubs).toHaveLength(1);
      expect(pubs[0]!.state).toBe("published");
      expect(pubs[0]!.payload.text).toBe(
        `**Alice Operator (via Paperclip)**\n\nUpdate from Paperclip for ${label}`,
      );
    }

    expect(dmConv!.externalThreadId).toBe(`telegram:${externalUserId}`);
    expect(groupConv!.externalThreadId).toBe("telegram:-100999");
    expect(forumConv!.externalThreadId).toBe("telegram:-100123:42");
  });

  it("delivers explicit publishBoardMessage with text + attachment in order, wakes agent once, routes reply back to Telegram forum topic, and passes idleChatHistoryChecks", async () => {
    const fixture = await seedCompany();
    const { callbacks, endpoint, service, runtime, wakeup } = await configuredTelegramEndpoint(fixture, {
      storage: {
        getObject: async () => ({
          stream: Readable.from([Buffer.from("report body")]),
          contentLength: 11,
          contentType: "text/plain",
        }),
      } as never,
    });
    const externalUserId = "901234562";

    const dm = makeThread({
      channelId: externalUserId,
      id: `telegram:${externalUserId}`,
      isDM: true,
      name: "Telegram DM",
    });
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: dm.thread,
      message: makeMessage({
        id: `${externalUserId}:1`,
        text: "Qualify setup",
        userId: externalUserId,
      }),
      trigger: "direct_message",
    });
    await qualifySetupRoundTrip(service, endpoint.id, externalUserId);
    await service.test(endpoint.id);

    await service.handleWebhook(
      endpoint.publicId,
      "telegram",
      new Request("https://paperclip.example/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 201,
          my_chat_member: {
            chat: { id: -100123, type: "supergroup", title: "Forum Supergroup" },
            new_chat_member: { status: "member" },
          },
        }),
      }),
    );
    const resources = await service.listResources(endpoint.id);
    await service.replaceResources(
      endpoint.id,
      resources.map((resource) => ({ id: resource.id, enabled: true })),
    );
    const updatedCallbacks = runtime.configurations.get(endpoint.id)?.callbacks ?? callbacks;
    const forumThread = makeThread({
      channelId: "-100123",
      id: "telegram:-100123:42",
      isDM: false,
      name: "Forum Topic 42",
    });
    await deliverMessage({
      callbacks: updatedCallbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: forumThread.thread,
      message: makeMessage({
        id: "-100123:42:1",
        text: "@paperclip_bot initial forum request",
        userId: externalUserId,
        mentioned: true,
      }),
      trigger: "mention",
    });

    const { userId } = await seedLinkedOperator(
      fixture.companyId,
      endpoint.id,
      service,
      externalUserId,
      "Bob Operator",
    );
    const conversations = await service.listConversations(endpoint.id);
    const forumConv = conversations.find((c) => c.externalThreadId === "telegram:-100123:42")!;
    expect(forumConv).toBeTruthy();

    const attachment = await seedAttachment(fixture.companyId, forumConv.issueId, "notes.txt");
    const wakeCountBefore = wakeup.mock.calls.length;

    const app = routesApp(db, fixture.companyId, service, userId);

    const res = await request(app)
      .post(`/api/chat-endpoints/${endpoint.id}/conversations/${forumConv.id}/publications`)
      .send({
        body: "Please review this attached report",
        idempotencyKey: `board-send-${randomUUID()}`,
        attachmentIds: [attachment.id],
      });
    expect(res.status).toBe(201);

    // Woke assigned agent exactly once with durableChatRequest receipt bound to action.id
    expect(wakeup.mock.calls.length).toBe(wakeCountBefore + 1);
    const wakeCall = wakeup.mock.calls.at(-1)!;
    expect(wakeCall[0]).toBe(fixture.assignedAgentId);
    expect(wakeCall[1]?.durableChatRequest).toBeTruthy();

    // Both text + attachment publications delivered in order
    const [boardAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "telegram_board_message"),
        ),
      );
    expect(boardAction?.status).toBe("processed");
    expect(wakeCall[1]?.durableChatRequest?.id).toBe(boardAction!.id);
    expect(wakeCall[1]?.idempotencyKey).toBe(wakeCall[1]?.durableChatRequest?.idempotencyKey);

    // Simulate restart between wakeup admission and marking action processed:
    // re-running processPendingTelegramBoardMessages reuses the exact same durableChatRequest.id
    await db
      .update(chatActions)
      .set({ status: "received" })
      .where(eq(chatActions.id, boardAction!.id));
    await service.processPendingTelegramBoardMessages();
    const retryWakeCall = wakeup.mock.calls.at(-1)!;
    expect(retryWakeCall[1]?.durableChatRequest?.id).toBe(boardAction!.id);
    expect(retryWakeCall[1]?.idempotencyKey).toBe(wakeCall[1]?.idempotencyKey);
    const commentId = String(boardAction!.payload.commentId);
    const pubs = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.commentId, commentId))
      .orderBy(asc(chatPublications.createdAt));
    expect(pubs).toHaveLength(2);
    expect(pubs[0]!.state).toBe("published");
    expect(pubs[0]!.payload.text).toBe(
      "**Bob Operator (via Paperclip)**\n\nPlease review this attached report",
    );
    expect(pubs[1]!.state).toBe("published");
    expect(pubs[1]!.payload.attachmentIds).toEqual([attachment.id]);

    // Simulate deferred_issue_execution hold: resumeDeferredChatWake must
    // recheck authorization and resume the exact same durableChatRequest receipt.
    await db
      .update(agentWakeupRequests)
      .set({
        status: "deferred_issue_execution",
        runId: null,
        finishedAt: null,
      })
      .where(eq(agentWakeupRequests.id, boardAction!.id));
    const wakeCountBeforeDeferred = wakeup.mock.calls.length;
    await resumeDeferredChatWake(db, {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      issueId: forumConv.issueId,
      requestId: boardAction!.id,
      recoverySweep: true,
    });
    expect(wakeup.mock.calls.length).toBe(wakeCountBeforeDeferred + 1);
    const deferredResumeCall = wakeup.mock.calls.at(-1)!;
    expect(deferredResumeCall[1]?.durableChatRequest?.id).toBe(boardAction!.id);
    expect(deferredResumeCall[1]?.durableChatRequest?.resumeDeferred).toBe(true);

    // Mark the wakeup request completed and verify idleChatHistoryChecks
    await db
      .update(agentWakeupRequests)
      .set({ status: "completed", finishedAt: new Date() })
      .where(eq(agentWakeupRequests.id, boardAction!.id));
    expect(await chatHistoryActionBlocks(db, boardAction!.id)).toBe(false);

    // Agent reply return-path routes back to the exact Telegram forum topic
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: userId,
      contextSnapshot: {
        issueId: forumConv.issueId,
        source: "issue.comment",
        wakeCommentId: commentId,
      },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId,
      issueId: forumConv.issueId,
      responsibleUserId: userId,
      messageIds: [commentId],
      cause: "user_message",
    });

    const replyComment = await addSelectedChatFinal({
      companyId: fixture.companyId,
      issueId: forumConv.issueId,
      agentId: fixture.assignedAgentId,
      runId,
      body: "Reviewed the report and updated the plan.",
    });
    await service.processPendingPublications();

    const replyPubs = await readChatPublicationsByCommentId(replyComment.id);
    expect(replyPubs).toHaveLength(1);
    expect(replyPubs[0]!.state).toBe("published");
    expect(replyPubs[0]!.conversationId).toBe(forumConv.id);
    expect(replyPubs[0]!.payload.text).toContain("Reviewed the report and updated the plan.");
  });

  it("rejects unlinked operators with 403, cancels queued delivery if link is revoked before drain, and enforces paused/blocked task guards", async () => {
    const fixture = await seedCompany();
    const { callbacks, endpoint, service } = await configuredTelegramEndpoint(fixture);
    const externalUserId = "901234563";

    const dm = makeThread({
      channelId: externalUserId,
      id: `telegram:${externalUserId}`,
      isDM: true,
      name: "Telegram DM",
    });
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "telegram",
      thread: dm.thread,
      message: makeMessage({
        id: `${externalUserId}:1`,
        text: "Start DM task for auth checks",
        userId: externalUserId,
      }),
      trigger: "direct_message",
    });
    await qualifySetupRoundTrip(service, endpoint.id, externalUserId);
    await service.test(endpoint.id);

    const [dmConv] = await service.listConversations(endpoint.id);
    expect(dmConv).toBeTruthy();

    // 1. Unlinked operator gets 403 with clear instructions
    const unlinkedUserId = await seedUnlinkedOperator(fixture.companyId);
    await expect(
      issueService(db).addComment(
        dmConv!.issueId,
        "Unlinked attempt",
        { userId: unlinkedUserId },
        { authorType: "user", mirrorToSlack: true },
      ),
    ).rejects.toThrow(
      "Link your Telegram account to this connection before sending a message to its Telegram conversation",
    );

    const { userId, principal } = await seedLinkedOperator(
      fixture.companyId,
      endpoint.id,
      service,
      externalUserId,
      "Carol Operator",
    );

    // 2. Paused task / hold respects assertSlackBoardWorkAllowed
    const [hold] = await db
      .insert(issueTreeHolds)
      .values({
        companyId: fixture.companyId,
        rootIssueId: dmConv!.issueId,
        mode: "pause",
        status: "active",
      })
      .returning();
    await expect(
      service.publishBoardMessage(
        endpoint.id,
        dmConv!.id,
        "Should be blocked by pause",
        `paused-${randomUUID()}`,
        userId,
      ),
    ).rejects.toThrow(/paused/i);
    await db
      .update(issueTreeHolds)
      .set({ status: "released", releasedAt: new Date() })
      .where(eq(issueTreeHolds.id, hold!.id));

    // 3. Revoking the link before worker drain cancels delivery/reply cleanly
    // Stage a pending telegram_board_message action + publication directly via comment + receive state
    const comment = await issueService(db).addComment(
      dmConv!.issueId,
      "Message before revocation",
      { userId },
      { authorType: "user", mirrorToSlack: true },
    );
    const [action] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "telegram_board_message"),
          eq(chatActions.providerActionId, `board-comment:${comment.id}`),
        ),
      );
    expect(action).toBeTruthy();

    // Put action in `received` (as if queued by publishBoardMessage before drain)
    await db
      .update(chatActions)
      .set({ status: "received" })
      .where(eq(chatActions.id, action!.id));

    // Revoke the user's Telegram link before draining
    await db
      .update(chatIdentityLinks)
      .set({ status: "revoked", revokedAt: new Date() })
      .where(
        and(
          eq(chatIdentityLinks.endpointId, endpoint.id),
          eq(chatIdentityLinks.principalId, principal.id),
        ),
      );

    await service.processPendingTelegramBoardMessages();
    await service.processPendingPublications();

    const [cancelledAction] = await db
      .select()
      .from(chatActions)
      .where(eq(chatActions.id, action!.id));
    expect(cancelledAction?.status).toBe("cancelled");
    expect(cancelledAction?.result?.code).toBe("telegram_board_work_not_authorized");

    const pubs = await readChatPublicationsByCommentId(comment.id);
    expect(pubs).toHaveLength(1);
    expect(pubs[0]!.state).toBe("cancelled");

    // Cancelled telegram_board_message also passes idleChatHistoryChecks
    expect(await chatHistoryActionBlocks(db, cancelledAction!.id)).toBe(false);
  });
});
