import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  activityLog,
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
  executionWorkspaces,
  fastResponseRequests,
  heartbeatRunEvents,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issueRelations,
  issues,
  issueTreeHolds,
  projects,
  type Db,
} from "@paperclipai/db";
import type { Attachment } from "chat";
import { chatHistoryActionBlocks } from "../helpers/chat-history-proof.js";
import { idleChatHistoryChecks } from "../../services/chat-channels/idle-history-proof.js";
import { registerChatActionWork } from "../../services/chat-action-work.js";
import { createDeliveryWorkCoordinator } from "../../services/delivery-work-coordinator.js";
import {
  DELIVERY_QUEUES,
  subscribeDeliveryWork,
} from "../../services/delivery-work-notifications.js";
import { aiConnectionService } from "../../services/ai-connections.js";
import { fastResponseService } from "../../services/fast-responses.js";
import { fastResponseReceipt } from "../../services/fast-response-provider.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { issueService } from "../../services/issues.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { enqueueSafeNativeChatProgress } from "../../services/chat-run-publications.js";
import { projectSafeChatPublication } from "../../services/chat-publication-projection.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { slackBoardReplyBindings } from "../../services/slack-board-messages.js";
import { authorizeTeamsBoardPublication } from "../../services/chat-channels/microsoft-teams/board-authority.js";
import {
  pendingExternalConversationSettlement,
  settleExternalConversation,
} from "../../services/slack-conversation-lifecycle.js";
import { externalConversationStateSql } from "../../services/slack-conversation-state.js";
import { loadIdleExternalChatIssueIds } from "../../services/attention-feed-presentation.js";
import { idleWorkSnapshot } from "../../services/task-admission.js";
import { PaperclipRunnerToolAuthority } from "../../services/native-runtime/paperclip-runner-tool-authority.js";
import { NativeChatAttachmentReadScope } from "../../services/native-runtime/chat-attachment-read.js";
import type { ChatSdkRuntime } from "../../services/chat-sdk-runtime.js";
import {
  describeEmbeddedPostgres,
  FakeChatSdkRuntime,
  makeMessage,
  makeThread,
  type TestDb,
} from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

const TEAMS_SERVICE_URL = "https://smba.trafficmanager.net/amer/";

function teamsEncodedThreadId(conversationId: string, serviceUrl = TEAMS_SERVICE_URL) {
  return `teams:${Buffer.from(conversationId).toString("base64url")}:${Buffer.from(serviceUrl).toString("base64url")}`;
}

describeEmbeddedPostgres("chat channels: teams runtime parity and board sync", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(async () => {
    db = h.db;
    await instanceSettingsService(db).updateExperimental({
      enableChatConnectors: true,
      enableMicrosoftTeamsBot: true,
    });
  });

  const {
    seedCompany,
    readChatConversationsByEndpointId,
    readIssueCommentsByIssueId,
    readChatDeliveriesByEndpointId,
    readIssuesById,
    readChatPublicationsByEndpointId,
    readChatPublicationsByCommentId,
    createService,
    createStorageService,
    chatWakeContext,
    addSelectedChatFinal,
    configuredTeamsEndpoint,
    deliverMessage,
    waitForProcessedReceiptRemoval,
    linkLifecycleFixtureActor,
  } = h;

  async function linkTeamsBoardOwner(
    companyId: string,
    endpointId: string,
    providerAccountId: string,
    externalId = `teams-board-owner-${randomUUID()}`,
  ) {
    const [principal] = await db
      .insert(chatExternalPrincipals)
      .values({
        companyId,
        provider: "microsoft-teams",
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
        paperclipUserId: "owner-user",
        status: "linked",
        confirmedAt: new Date(),
      })
      .returning();
    return { principal: principal!, link: link! };
  }

  async function activeTeamsChannelConversation(
    fixture: Awaited<ReturnType<typeof seedCompany>>,
    surface: "channel" | "group" | "dm" = "channel",
    overrides: Parameters<typeof configuredTeamsEndpoint>[1] = {},
  ) {
    const context = await configuredTeamsEndpoint(fixture, overrides);
    const channelBaseId =
      surface === "dm"
        ? `a:personal-${randomUUID()}`
        : surface === "group"
          ? `19:group-${randomUUID()}@thread.v2`
          : `19:channel-${randomUUID()}@thread.tacv2`;
    const rootMessageId = "1740000001001";
    const conversationId =
      surface === "channel"
        ? `${channelBaseId};messageid=${rootMessageId}`
        : channelBaseId;
    await db
      .update(chatEndpoints)
      .set({
        status: "active",
        activatedAt: new Date(),
        ...(surface === "group" ? { allowGroupChats: true } : {}),
        ...(surface === "dm" ? { allowDirectMessages: true } : {}),
      })
      .where(eq(chatEndpoints.id, context.endpoint.id));
    if (surface === "channel") {
      await db.insert(chatEndpointResources).values({
        companyId: fixture.companyId,
        endpointId: context.endpoint.id,
        type: "channel",
        providerResourceId: channelBaseId,
        label: "Engineering",
        availability: "available",
        enabled: true,
      });
    }
    const thread = makeThread({
      channelId: teamsEncodedThreadId(channelBaseId),
      id: teamsEncodedThreadId(conversationId),
      isDM: surface === "dm",
      name: surface === "dm" ? "Direct Message" : "Engineering",
    });
    const configured = await context.service.get(context.endpoint.id);
    await deliverMessage({
      callbacks: context.callbacks,
      endpointId: context.endpoint.id,
      provider: "microsoft-teams",
      thread: thread.thread,
      message: makeMessage({
        id: rootMessageId,
        text:
          surface === "dm"
            ? "Start Teams task"
            : `@${configured.botUsername ?? "Maya in Teams"} start Teams task`,
        mentioned: surface !== "dm",
        raw: {
          id: rootMessageId,
          type: "message",
          timestamp: "2026-09-06T12:00:00.000Z",
          text:
            surface === "dm"
              ? "Start Teams task"
              : `<at>${configured.botUsername ?? "Maya in Teams"}</at> start Teams task`,
          conversation: {
            id: conversationId,
            conversationType:
              surface === "dm"
                ? "personal"
                : surface === "group"
                  ? "groupChat"
                  : "channel",
            tenantId: configured.providerAccountId,
          },
          channelData: { tenant: { id: configured.providerAccountId } },
          entities:
            surface === "dm"
              ? []
              : [
                  {
                    type: "mention",
                    text: `<at>${configured.botUsername ?? "Maya in Teams"}</at>`,
                    mentioned: {
                      id: `28:${configured.botExternalId}`,
                      name: configured.botUsername ?? "Maya in Teams",
                    },
                  },
                ],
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
      channelBaseId,
      conversationId,
      rootMessageId,
      thread,
      conversation: conversation!,
    };
  }

  it("T1 + W2-2 + W2-3: adds/removes inbound eyes reaction, fires early typing, updates fast response across native progress phases, and retires it in place on terminal reply with zero idle work", async () => {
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
    const { callbacks, endpoint, runtime, service, wakeup } =
      await configuredTeamsEndpoint(fixture);
    const configured = await service.get(endpoint.id);
    const channelBaseId = `19:fast-teams-${randomUUID()}@thread.tacv2`;
    const rootId = "1740000010001";
    const threadId = teamsEncodedThreadId(`${channelBaseId};messageid=${rootId}`);
    await db
      .update(chatEndpoints)
      .set({ status: "active", activatedAt: new Date() })
      .where(eq(chatEndpoints.id, endpoint.id));
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      type: "channel",
      providerResourceId: channelBaseId,
      label: "Fast Teams",
      availability: "available",
      enabled: true,
    });

    const binding = await aiConnectionService(db).save(
      fixture.companyId,
      "owner-user",
      {
        provider: "openrouter",
        method: "api_key",
        name: "Teams Fast Test",
        ownership: "shared",
        apiKey: "fixture-key",
        agentIds: [],
        allAgents: true,
      },
      "fixture-key",
    );
    const provider = vi.fn(async () => ({
      text: "On it — inspecting the Teams layout rules.",
      receipt: fastResponseReceipt({
        usage: { inputTokens: 64, outputTokens: 10 },
        response: { body: { usage: { cost: 0.00001 } } },
      }),
    }));
    const fast = fastResponseService(db, {
      provider,
      authorizeExternal: service.authorizeFastResponse,
    });
    await fast.configure(fixture.companyId, "owner-user", {
      enabled: true,
      ...binding,
      model: "openai/gpt-oss-120b",
      allowSponsored: true,
    });

    const t0 = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(t0);
    onTestFinished(() => now.mockRestore());

    const channel = makeThread({
      channelId: teamsEncodedThreadId(channelBaseId),
      id: threadId,
      name: "Fast Teams",
    });
    const startTypingSpy = vi.spyOn(channel.thread, "startTyping");

    await deliverMessage({
      callbacks,
      provider: "microsoft-teams",
      endpointId: endpoint.id,
      thread: channel.thread,
      message: makeMessage({
        id: rootId,
        text: `@${configured.botUsername ?? "Maya in Teams"} fix the Teams card padding`,
        mentioned: true,
      }),
      trigger: "mention",
    });

    const teamsTransport = runtime.endpoints.get(endpoint.id)!;
    // Early typing indicator + inbound eyes receipt reaction are dispatched immediately.
    expect(startTypingSpy).toHaveBeenCalledWith("Working…");
    await vi.waitFor(() => {
      expect(teamsTransport.reactions).toContainEqual({
        threadId,
        messageId: rootId,
        emoji: "eyes",
      });
    });

    const [job] = await db
      .select()
      .from(fastResponseRequests)
      .where(eq(fastResponseRequests.companyId, fixture.companyId));
    expect(job).toBeDefined();
    expect(wakeup).toHaveBeenCalledTimes(1);

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        runtimeMode: "native",
        status: "queued",
        contextSnapshot: {
          issueId: job!.issueId,
          wakeCommentId: job!.sourceCommentId,
        },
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

    await fast.process(job!);
    await service.processPendingPublications();
    expect(teamsTransport.posts).toHaveLength(1);
    expect(teamsTransport.posts[0]).toMatchObject({
      threadId,
      text: "On it — inspecting the Teams layout rules.",
    });

    // Transition run to running; generic working base is superseded by the contextual fast response.
    await db
      .update(heartbeatRuns)
      .set({
        status: "running",
        contextSnapshot: await chatWakeContext({
          endpointId: endpoint.id,
          issueId: job!.issueId!,
          provider: "microsoft-teams",
          providerMessageId: rootId,
        }),
      })
      .where(eq(heartbeatRuns.id, run!.id));
    await db.insert(chatPublications).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      conversationId: job!.conversationId!,
      issueId: job!.issueId!,
      idempotencyKey: `run:${run!.id}:working:${endpoint.id}`,
      payload: { text: "Maya is working…", progressState: "working" },
      state: "pending",
      createdAt: new Date(t0),
    });
    await service.processPendingPublications();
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

    // 1. Read tool phase after 5s grace edits the fast-response message in place!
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
        scope: { companyId: fixture.companyId, issueId: job!.issueId! },
      }),
    ).toBe(1);
    await service.processPendingPublications();
    expect(teamsTransport.posts).toHaveLength(1);
    expect(teamsTransport.edits.at(-1)?.text).toBe("Maya is reading files…");

    // 2. First public progress note delivers immediately without waiting 15s and edits the same message!
    await db.insert(heartbeatRunEvents).values({
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId: run!.id,
      seq: 2,
      eventType: "item.completed",
      payload: {
        prpEvent: {
          schema: "paperclip.prp.event.v1",
          eventType: "item.completed",
          runId: run!.id,
          payload: {
            kind: "agentMessage",
            channel: "progress",
            text: "Found the Adaptive Card container spacing.",
          },
        },
      },
      createdAt: new Date(t0 + 6_000),
    });
    now.mockReturnValue(t0 + 6_200);
    expect(
      await enqueueSafeNativeChatProgress(db, {
        scope: { companyId: fixture.companyId, issueId: job!.issueId! },
      }),
    ).toBe(1);
    await service.processPendingPublications();
    expect(teamsTransport.posts).toHaveLength(1);
    expect(teamsTransport.edits.at(-1)?.text).toContain(
      "Found the Adaptive Card container spacing.",
    );

    // 3. Final authored reply retires the fast-response/progress placeholder in place and removes eyes reaction!
    await addSelectedChatFinal({
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      issueId: job!.issueId!,
      runId: run!.id,
      body: "Updated the Teams card padding to 12px.",
    });
    await service.processPendingPublications();
    expect(teamsTransport.posts).toHaveLength(1);
    expect(teamsTransport.edits.at(-1)?.text).toBe(
      "Updated the Teams card padding to 12px.",
    );

    await waitForProcessedReceiptRemoval(endpoint.id, {
      threadId,
      messageId: rootId,
      emoji: "eyes",
    });
    expect(teamsTransport.removedReactions).toContainEqual({
      threadId,
      messageId: rootId,
      emoji: "eyes",
    });

    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date(t0 + 7_000) })
      .where(eq(heartbeatRuns.id, run!.id));
    await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(0));
  });

  it("T1b: retires a Teams fast-response message directly into an interaction prompt without intermediate progress", async () => {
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
    const {
      callbacks,
      endpoint,
      configured,
      runtime,
      service,
      thread,
      conversation,
    } = await activeTeamsChannelConversation(fixture, "dm");
    await db
      .update(agentWakeupRequests)
      .set({ status: "completed" })
      .where(eq(agentWakeupRequests.companyId, fixture.companyId));
    const teamsTransport = runtime.endpoints.get(endpoint.id)!;
    teamsTransport.posts.length = 0;
    teamsTransport.edits.length = 0;

    const binding = await aiConnectionService(db).save(
      fixture.companyId,
      "owner-user",
      {
        provider: "openrouter",
        method: "api_key",
        name: "Teams Direct Retire",
        ownership: "shared",
        apiKey: "fixture-key",
        agentIds: [],
        allAgents: true,
      },
      "fixture-key",
    );
    const fast = fastResponseService(db, {
      provider: async () => ({
        text: "On it — checking right away.",
        receipt: fastResponseReceipt({
          usage: { inputTokens: 40, outputTokens: 6 },
          response: { body: { usage: { cost: 0.00001 } } },
        }),
      }),
      authorizeExternal: service.authorizeFastResponse,
    });
    await fast.configure(fixture.companyId, "owner-user", {
      enabled: true,
      ...binding,
      model: "openai/gpt-oss-120b",
      allowSponsored: true,
    });

    const followUpId = "1740000015002";
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: thread.thread,
      message: makeMessage({
        id: followUpId,
        text: "Deploy staging right now",
        mentioned: false,
        raw: {
          id: followUpId,
          type: "message",
          timestamp: "2026-09-06T12:05:00.000Z",
          text: "Deploy staging right now",
          conversation: {
            id: `a:personal-${endpoint.id}`,
            conversationType: "personal",
            tenantId: configured.providerAccountId,
          },
          channelData: { tenant: { id: configured.providerAccountId } },
        },
      }),
      trigger: "direct_message",
    });

    const [job] = await db
      .select()
      .from(fastResponseRequests)
      .where(eq(fastResponseRequests.companyId, fixture.companyId));
    expect(job).toBeDefined();

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        runtimeMode: "native",
        status: "running",
        contextSnapshot: await chatWakeContext({
          endpointId: endpoint.id,
          issueId: conversation.issueId,
          provider: "microsoft-teams",
          providerMessageId: followUpId,
        }),
      })
      .returning();
    await db
      .update(agentWakeupRequests)
      .set({ runId: run!.id })
      .where(
        and(
          eq(agentWakeupRequests.companyId, fixture.companyId),
          eq(agentWakeupRequests.agentId, fixture.assignedAgentId),
          eq(agentWakeupRequests.status, "queued"),
        ),
      );

    await fast.process(job!);
    await service.processPendingPublications();
    expect(teamsTransport.posts).toHaveLength(1);
    expect(teamsTransport.posts[0]?.text).toBe("On it — checking right away.");

    // Agent immediately asks a confirmation interaction before any native progress fires.
    await issueThreadInteractionService(db).create(
      { id: conversation.issueId, companyId: fixture.companyId },
      {
        kind: "request_confirmation",
        sourceRunId: run!.id,
        title: "Deploy to staging?",
        payload: {
          version: 1,
          prompt: "Confirm staging rollout",
        },
      },
      {
        agentId: fixture.assignedAgentId,
        runId: run!.id,
      },
    );
    await service.processPendingPublications();
    // Interaction prompt edited the fast-response ack in place rather than posting a second message!
    expect(teamsTransport.posts).toHaveLength(1);
    expect(teamsTransport.edits).toHaveLength(1);
    expect(teamsTransport.edits[0]?.threadId).toBe(thread.thread.id);

    // Even if an earlier native-progress row shares that providerMessageId in
    // chat_publications, once the first interaction owns chat_message_links a
    // second interaction from the same run must post separately rather than
    // overwriting the first pending card!
    const firstMessageId = (
      await readChatPublicationsByEndpointId(endpoint.id)
    ).find((row) => row.providerMessageId)?.providerMessageId;
    expect(firstMessageId).toBeTruthy();
    await db.insert(chatPublications).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      conversationId: conversation.id,
      issueId: conversation.issueId,
      idempotencyKey: `run:${run!.id}:working:${endpoint.id}:native:historical`,
      payload: projectSafeChatPublication({
        classification: "external",
        source: "safe_milestone",
        progressState: "working",
        text: "Maya is checking staging…",
      }),
      state: "published",
      providerMessageId: firstMessageId!,
      publishedAt: new Date(),
    });
    const firstInteractionPub = (
      await readChatPublicationsByEndpointId(endpoint.id)
    ).find((row) => row.idempotencyKey.startsWith("interaction:"));
    expect(firstInteractionPub?.providerMessageId).toBe(firstMessageId);

    await issueThreadInteractionService(db).create(
      { id: conversation.issueId, companyId: fixture.companyId },
      {
        kind: "request_confirmation",
        sourceRunId: run!.id,
        title: "Notify release channel?",
        payload: {
          version: 1,
          prompt: "Confirm release channel notification",
        },
      },
      {
        agentId: fixture.assignedAgentId,
        runId: run!.id,
      },
    );
    await service.processPendingPublications();
    // Second interaction posted as a separate message with its own distinct providerMessageId!
    expect(teamsTransport.posts).toHaveLength(2);
    const interactionPubs = (
      await readChatPublicationsByEndpointId(endpoint.id)
    ).filter((row) => row.idempotencyKey.startsWith("interaction:"));
    expect(interactionPubs).toHaveLength(2);
    expect(
      new Set(interactionPubs.map((row) => row.providerMessageId)).size,
    ).toBe(2);
  });

  it("T2 + W2-1: mirrors Board comments and explicit sends to Teams with user attribution, routes agent replies back, recovers scheduler outages, and passes idle-history-proof", async () => {
    const fixture = await seedCompany();
    const {
      endpoint,
      configured,
      runtime,
      service,
      wakeup,
      thread,
      conversation,
    } = await activeTeamsChannelConversation(fixture, "channel");
    const workWake = vi.fn();
    const stopObserver = subscribeDeliveryWork(
      db,
      DELIVERY_QUEUES.chatBoardMessages,
      workWake,
    );
    onTestFinished(() => {
      stopObserver();
      expect(workWake).toHaveBeenCalled();
    });

    const teamsTransport = runtime.endpoints.get(endpoint.id)!;
    teamsTransport.posts.length = 0;
    wakeup.mockClear();

    // Cloud default (enableChatConnectors: true, enableMicrosoftTeamsBot: false) must NOT mirror Board comments to Teams.
    await instanceSettingsService(db).updateExperimental({
      enableChatConnectors: true,
      enableMicrosoftTeamsBot: false,
    });
    const unmirroredComment = await issueService(db).addComment(
      conversation.issueId,
      "Internal comment while enableMicrosoftTeamsBot is disabled",
      { userId: "owner-user" },
      { authorType: "user", mirrorToSlack: true },
    );
    expect(await readChatPublicationsByCommentId(unmirroredComment.id)).toHaveLength(0);

    await instanceSettingsService(db).updateExperimental({
      enableChatConnectors: true,
      enableMicrosoftTeamsBot: true,
    });

    // Unlinked Board author is rejected cleanly with 403.
    await expect(
      issueService(db).addComment(
        conversation.issueId,
        "Unlinked Board comment",
        { userId: "owner-user" },
        { authorType: "user", mirrorToSlack: true },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await linkTeamsBoardOwner(
      fixture.companyId,
      endpoint.id,
      configured.providerAccountId!,
    );

    const clientRequestId = randomUUID();
    const comment = await issueService(db).addComment(
      conversation.issueId,
      "Please review the Teams rollout plan",
      { userId: "owner-user" },
      { authorType: "user", mirrorToSlack: true, clientRequestId },
    );
    expect(
      (
        await issueService(db).addComment(
          conversation.issueId,
          "Please review the Teams rollout plan",
          { userId: "owner-user" },
          { authorType: "user", mirrorToSlack: true, clientRequestId },
        )
      ).id,
    ).toBe(comment.id);

    await service.processPendingPublications();
    expect(teamsTransport.posts).toEqual([
      {
        threadId: thread.thread.id,
        text: "**Owner User (via Paperclip)**\n\nPlease review the Teams rollout plan",
      },
    ]);

    // Verify idle-history-proof does not treat processed teams_board_message as blocking sleep!
    const [boardAction] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "teams_board_message"),
        ),
      );
    expect(boardAction?.status).toBe("processed");
    expect(await chatHistoryActionBlocks(db, boardAction!.id)).toBe(false);

    // Agent reply return-path: internal agent writes stay internal, selected final reply routes back to Teams!
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      responsibleUserId: "owner-user",
      contextSnapshot: {
        issueId: conversation.issueId,
        source: "issue.comment",
        wakeCommentId: comment.id,
      },
    });
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId,
      issueId: conversation.issueId,
      responsibleUserId: "owner-user",
      messageIds: [comment.id],
      cause: "user_message",
    });
    await issueService(db).addComment(
      conversation.issueId,
      "Internal scratchpad note",
      { agentId: fixture.assignedAgentId, runId },
      { authorizationReason: "internal_agent_write" },
    );
    await addSelectedChatFinal({
      companyId: fixture.companyId,
      issueId: conversation.issueId,
      agentId: fixture.assignedAgentId,
      runId,
      body: "The Teams rollout plan is ready.",
    });
    await service.processPendingPublications();
    await service.processPendingPublications();
    expect(teamsTransport.posts.map((post) => post.text)).toEqual([
      "**Owner User (via Paperclip)**\n\nPlease review the Teams rollout plan",
      "The Teams rollout plan is ready.",
    ]);

    // Explicit Board send reopens done/blocked tasks, wakes agent once, and deduplicates idempotency keys.
    await db
      .update(issues)
      .set({ status: "done" })
      .where(eq(issues.id, conversation.issueId));
    wakeup.mockClear();
    const explicitKey = randomUUID();
    await service.publishBoardMessage(
      endpoint.id,
      conversation.id,
      "Reopen and ship Wave 2",
      explicitKey,
      "owner-user",
    );
    await service.publishBoardMessage(
      endpoint.id,
      conversation.id,
      "Reopen and ship Wave 2",
      explicitKey,
      "owner-user",
    );
    expect((await issueService(db).getById(conversation.issueId))?.status).toBe(
      "todo",
    );
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(
      teamsTransport.posts.filter((post) =>
        post.text.includes("Reopen and ship Wave 2"),
      ),
    ).toHaveLength(1);

    // Scheduler outage keeps teams_board_message in `received` and recovers cleanly through registerChatActionWork.
    wakeup.mockRejectedValueOnce(new Error("temporary scheduler outage"));
    await service.publishBoardMessage(
      endpoint.id,
      conversation.id,
      "Recover after scheduler outage",
      randomUUID(),
      "owner-user",
    );
    expect(
      await db
        .select()
        .from(chatActions)
        .where(
          and(
            eq(chatActions.endpointId, endpoint.id),
            eq(chatActions.kind, "teams_board_message"),
            eq(chatActions.status, "received"),
          ),
        ),
    ).toHaveLength(1);

    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (error) => {
        throw error;
      },
    });
    try {
      await registerChatActionWork(coordinator, service, () => true).ready;
      await vi.waitFor(async () => {
        expect(
          await db
            .select()
            .from(chatActions)
            .where(
              and(
                eq(chatActions.endpointId, endpoint.id),
                eq(chatActions.kind, "teams_board_message"),
                eq(chatActions.status, "received"),
              ),
            ),
        ).toHaveLength(0);
      });
      await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(0));
    } finally {
      await coordinator.stop();
    }
    await service.processPendingPublications();
    expect(
      teamsTransport.posts.filter((post) =>
        post.text.includes("Recover after scheduler outage"),
      ),
    ).toHaveLength(1);
  });

  it.each([
    "revoked",
    "relinked",
    "channel-disabled",
    "group-disabled",
    "dm-disabled",
    "later-cancelled",
  ] as const)(
    "T2b: rechecks %s authority before queued Teams Board messages and agent replies",
    async (change) => {
      const fixture = await seedCompany();
      const surface =
        change === "group-disabled"
          ? "group"
          : change === "dm-disabled"
            ? "dm"
            : "channel";
      const { endpoint, configured, runtime, service, conversation } =
        await activeTeamsChannelConversation(fixture, surface);
      const teamsTransport = runtime.endpoints.get(endpoint.id)!;
      teamsTransport.posts.length = 0;

      const { link } = await linkTeamsBoardOwner(
        fixture.companyId,
        endpoint.id,
        configured.providerAccountId!,
      );
      const comment = await issueService(db).addComment(
        conversation.issueId,
        "Queued Teams Board message before authority change",
        { userId: "owner-user" },
        { authorType: "user", mirrorToSlack: true },
      );
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        status: "running",
        responsibleUserId: "owner-user",
        contextSnapshot: {
          issueId: conversation.issueId,
          source: "issue.comment",
          wakeCommentId: comment.id,
        },
      });
      await initializeRunIdentity(db, {
        companyId: fixture.companyId,
        runId,
        issueId: conversation.issueId,
        responsibleUserId: "owner-user",
        messageIds: [comment.id],
        cause: "user_message",
      });
      await addSelectedChatFinal({
        companyId: fixture.companyId,
        issueId: conversation.issueId,
        agentId: fixture.assignedAgentId,
        runId,
        body: "Queued Teams reply before authority change",
      });

      if (change === "later-cancelled") {
        const later = await issueService(db).addComment(
          conversation.issueId,
          "Separate cancelled request",
          { userId: "owner-user" },
          { authorType: "user", mirrorToSlack: true },
        );
        await db
          .update(chatActions)
          .set({ status: "cancelled" })
          .where(
            and(
              eq(chatActions.endpointId, endpoint.id),
              eq(sql<string>`${chatActions.payload}->>'commentId'`, later.id),
            ),
          );
        await db
          .update(chatPublications)
          .set({ state: "cancelled" })
          .where(eq(chatPublications.commentId, later.id));
      } else if (change === "channel-disabled") {
        await db
          .update(chatEndpointResources)
          .set({ enabled: false, updatedAt: new Date() })
          .where(eq(chatEndpointResources.id, conversation.resourceId!));
      } else if (change === "group-disabled") {
        await service.update(endpoint.id, { allowGroupChats: false }, "owner-user");
      } else if (change === "dm-disabled") {
        await service.update(
          endpoint.id,
          { allowDirectMessages: false },
          "owner-user",
        );
      } else {
        await db
          .update(chatIdentityLinks)
          .set({ status: "revoked", revokedAt: new Date() })
          .where(eq(chatIdentityLinks.id, link.id));
        if (change === "relinked") {
          await linkTeamsBoardOwner(
            fixture.companyId,
            endpoint.id,
            configured.providerAccountId!,
            `teams-relinked-${randomUUID()}`,
          );
        }
        expect(
          await slackBoardReplyBindings(db, {
            companyId: fixture.companyId,
            issueId: conversation.issueId,
            agentId: fixture.assignedAgentId,
            userId: "owner-user",
            commentIds: [comment.id],
          }),
        ).toEqual([]);
      }

      await service.processPendingPublications();
      if (change === "later-cancelled") {
        expect(teamsTransport.posts.map((post) => post.text)).toEqual([
          "**Owner User (via Paperclip)**\n\nQueued Teams Board message before authority change",
          "Queued Teams reply before authority change",
        ]);
      } else {
        expect(teamsTransport.posts).toEqual([]);
        expect(
          (await readChatPublicationsByEndpointId(endpoint.id))
            .filter((row) => row.commentId === comment.id || !row.commentId)
            .every((row) => ["cancelled", "published"].includes(row.state)),
        ).toBe(true);
        expect(
          (await readChatPublicationsByCommentId(comment.id)).every(
            (row) => row.state === "cancelled",
          ),
        ).toBe(true);
      }
    },
  );

  it.each(["cancelled", "paused", "blocked", "closed-workspace"] as const)(
    "T2c: enforces %s task guards on Teams Board composer and outbox recovery",
    async (guard) => {
      const fixture = await seedCompany();
      const { endpoint, configured, runtime, service, wakeup, conversation } =
        await activeTeamsChannelConversation(fixture, "channel");
      await linkTeamsBoardOwner(
        fixture.companyId,
        endpoint.id,
        configured.providerAccountId!,
      );
      const teamsTransport = runtime.endpoints.get(endpoint.id)!;
      teamsTransport.posts.length = 0;
      wakeup.mockClear();
      wakeup.mockRejectedValueOnce(new Error("scheduler unavailable"));

      await service.publishBoardMessage(
        endpoint.id,
        conversation.id,
        "Queued before guard",
        randomUUID(),
        "owner-user",
      );
      expect(teamsTransport.posts).toEqual([]);

      if (guard === "cancelled") {
        await db
          .update(issues)
          .set({ status: "cancelled" })
          .where(eq(issues.id, conversation.issueId));
      } else if (guard === "paused") {
        await db.insert(issueTreeHolds).values({
          companyId: fixture.companyId,
          rootIssueId: conversation.issueId,
          mode: "pause",
          status: "active",
        });
      } else if (guard === "blocked") {
        const [blocker] = await db
          .insert(issues)
          .values({
            companyId: fixture.companyId,
            title: "Unresolved blocker",
            status: "todo",
          })
          .returning();
        await db.insert(issueRelations).values({
          companyId: fixture.companyId,
          issueId: blocker!.id,
          relatedIssueId: conversation.issueId,
          type: "blocks",
        });
      } else if (guard === "closed-workspace") {
        const [project] = await db
          .insert(projects)
          .values({ companyId: fixture.companyId, name: "Teams Workspace" })
          .returning();
        const [workspace] = await db
          .insert(executionWorkspaces)
          .values({
            companyId: fixture.companyId,
            projectId: project!.id,
            mode: "isolated_workspace",
            strategyType: "git_worktree",
            name: "Closed",
            status: "archived",
            closedAt: new Date(),
          })
          .returning();
        await db
          .update(issues)
          .set({ executionWorkspaceId: workspace!.id })
          .where(eq(issues.id, conversation.issueId));
      }

      const beforeComments = await readIssueCommentsByIssueId(
        conversation.issueId,
      );
      await expect(
        service.publishBoardMessage(
          endpoint.id,
          conversation.id,
          "Must reject under guard",
          randomUUID(),
          "owner-user",
        ),
      ).rejects.toMatchObject({ status: 409 });
      expect(await readIssueCommentsByIssueId(conversation.issueId)).toHaveLength(
        beforeComments.length,
      );

      wakeup.mockClear();
      await service.processPendingDeliveries();
      expect(wakeup).not.toHaveBeenCalled();
      await service.processPendingPublications();
      expect(teamsTransport.posts).toEqual([]);
      expect(
        await db
          .select()
          .from(chatActions)
          .where(
            and(
              eq(chatActions.endpointId, endpoint.id),
              eq(chatActions.kind, "teams_board_message"),
            ),
          ),
      ).toEqual([expect.objectContaining({ status: "cancelled" })]);
    },
  );

  it.each(["concurrent", "lost-response"] as const)(
    "T2d: applies Teams Board resume once during %s dispatch",
    async (mode) => {
      const fixture = await seedCompany();
      const { endpoint, configured, runtime, service, wakeup, conversation } =
        await activeTeamsChannelConversation(fixture, "channel");
      await linkTeamsBoardOwner(
        fixture.companyId,
        endpoint.id,
        configured.providerAccountId!,
      );
      await db
        .update(issues)
        .set({ status: "done" })
        .where(eq(issues.id, conversation.issueId));
      const teamsTransport = runtime.endpoints.get(endpoint.id)!;
      teamsTransport.posts.length = 0;
      wakeup.mockClear();

      let release!: () => void;
      let reached!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      wakeup.mockImplementationOnce(async () => {
        await db
          .update(issues)
          .set({ status: "done" })
          .where(eq(issues.id, conversation.issueId));
        reached();
        if (mode === "lost-response") throw new Error("scheduler response lost");
        await blocked;
        return null;
      });

      const sending = service.publishBoardMessage(
        endpoint.id,
        conversation.id,
        "Single Teams resume",
        randomUUID(),
        "owner-user",
      );
      await entered;
      try {
        if (mode === "lost-response") await sending;
        await service.processPendingDeliveries();
        expect(
          (await issueService(db).getById(conversation.issueId))?.status,
        ).toBe("done");
        expect(wakeup).toHaveBeenCalledTimes(mode === "concurrent" ? 1 : 2);
        const resumes = await db
          .select()
          .from(activityLog)
          .where(
            and(
              eq(activityLog.companyId, fixture.companyId),
              eq(activityLog.entityId, conversation.issueId),
              eq(
                sql<string>`${activityLog.details}->>'source'`,
                "teams_board_message",
              ),
            ),
          );
        expect(resumes).toHaveLength(1);
      } finally {
        release();
        await sending;
      }
      await service.processPendingPublications();
      expect(
        teamsTransport.posts.filter((post) =>
          post.text.includes("Single Teams resume"),
        ),
      ).toHaveLength(1);
    },
  );

  it("T2e (#23924): completes concurrent Teams inbound admission and Board sends without deadlocking on a 1-connection pool", async () => {
    const fixture = await seedCompany();
    const singleConnDb = createDb(h.connectionString, {
      maxConnections: 1,
      idleTimeoutSeconds: 0,
      connectTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    const singleRuntime = new FakeChatSdkRuntime();
    const { chatChannelService } = await import("../../services/chat-channels.js");
    const singleWakeup = vi.fn(async () => ({ id: randomUUID() }));
    const singleService = chatChannelService(singleConnDb, {
      publicBaseUrl: "https://paperclip.example",
      runtime: singleRuntime as unknown as ChatSdkRuntime,
      fetch: (async () =>
        new Response(JSON.stringify({ access_token: "teams-single-conn" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof globalThis.fetch,
      heartbeat: {
        wakeup: singleWakeup,
        cancelRun: vi.fn(async () => null),
      },
    });
    try {
      const endpoint = await singleService.create(
        fixture.companyId,
        {
          provider: "microsoft-teams",
          assignedAgentId: fixture.assignedAgentId,
          name: "Maya Single Pool",
        },
        "owner-user",
      );
      const tenantId = randomUUID();
      await singleService.configure(
        endpoint.id,
        {
          action: "configure",
          credentials: {
            clientId: randomUUID(),
            tenantId,
            clientSecret: "teams-single-conn-secret",
          },
        },
        "owner-user",
      );
      const channelBaseId = `19:single-pool-${randomUUID()}@thread.tacv2`;
      const rootId = "1740000099001";
      await singleConnDb
        .update(chatEndpoints)
        .set({ status: "active", activatedAt: new Date() })
        .where(eq(chatEndpoints.id, endpoint.id));
      await singleConnDb.insert(chatEndpointResources).values({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        type: "channel",
        providerResourceId: channelBaseId,
        label: "Single Pool Channel",
        availability: "available",
        enabled: true,
      });
      await linkTeamsBoardOwner(fixture.companyId, endpoint.id, tenantId);

      const callbacks = singleRuntime.configurations.get(endpoint.id)?.callbacks;
      expect(callbacks).toBeDefined();
      const thread = makeThread({
        channelId: teamsEncodedThreadId(channelBaseId),
        id: teamsEncodedThreadId(`${channelBaseId};messageid=${rootId}`),
        name: "Single Pool Channel",
      });
      await deliverMessage({
        callbacks: callbacks!,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: thread.thread,
        message: makeMessage({
          id: rootId,
          text: "@Maya Single Pool start task",
          mentioned: true,
        }),
        trigger: "mention",
      });
      const [conversation] = await singleService.listConversations(endpoint.id);
      expect(conversation).toBeDefined();

      await Promise.all([
        singleService.publishBoardMessage(
          endpoint.id,
          conversation!.id,
          "Single-connection Board send 1",
          `single-conn-1-${randomUUID()}`,
          "owner-user",
        ),
        issueService(singleConnDb).addComment(
          conversation!.issueId,
          "Single-connection mirrored Board comment",
          { userId: "owner-user" },
          { authorType: "user", mirrorToSlack: true },
        ),
        deliverMessage({
          callbacks: callbacks!,
          endpointId: endpoint.id,
          provider: "microsoft-teams",
          thread: thread.thread,
          message: makeMessage({
            id: "1740000099002",
            text: "Thread follow-up while 1-connection pool is busy",
            mentioned: false,
          }),
          trigger: "subscribed_message",
        }),
      ]);
      await singleService.processPendingDeliveries();
      await singleService.processPendingPublications();

      const posts = singleRuntime.endpoints.get(endpoint.id)?.posts ?? [];
      expect(
        posts.some((post) =>
          post.text.includes("Single-connection Board send 1"),
        ),
      ).toBe(true);
      expect(
        posts.some((post) =>
          post.text.includes("Single-connection mirrored Board comment"),
        ),
      ).toBe(true);
    } finally {
      await singleService.shutdown();
      await singleConnDb.$client.end();
    }
  });

  it("T2f (#23924 2-connection barrier): serializes concurrent Board comments + reply lookups against settleExternalConversation and authorizeTeamsBoardPublication against revokeIdentityLink with zero 40P01 deadlocks", async () => {
    const fixture = await seedCompany();
    const {
      configured,
      conversation,
      endpoint,
      service,
    } = await activeTeamsChannelConversation(fixture);
    const { principal } = await linkTeamsBoardOwner(
      fixture.companyId,
      endpoint.id,
      configured.providerAccountId!,
    );
    const issueId = conversation.issueId;

    const twoConnDb = createDb(h.connectionString, { maxConnections: 2 });
    const waitForLockWaiters = async (minWaiters = 1) => {
      for (let i = 0; i < 80; i += 1) {
        const rows = await db.execute<{ count: number }>(
          sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if ((rows[0]?.count ?? 0) >= minWaiters) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error("Timed out waiting for PostgreSQL lock contention barrier");
    };

    try {
      // 1. Barrier proof A: Tx1 holds issues FOR UPDATE (as inside addComment), while
      // Tx2 (settleExternalConversation) locks chat_endpoints FOR UPDATE and blocks
      // waiting for issues FOR UPDATE. Tx1 then executes mirrorSlackBoardComment +
      // slackBoardReplyBindings without acquiring FOR SHARE on chat_endpoints,
      // completing cleanly with zero 40P01 deadlocks!
      let releaseIssueFence!: () => void;
      const issueFenceGate = new Promise<void>((resolve) => {
        releaseIssueFence = resolve;
      });
      let issueLockedResolve!: () => void;
      const issueLocked = new Promise<void>((resolve) => {
        issueLockedResolve = resolve;
      });

      const tx1Promise = twoConnDb.transaction(async (tx1) => {
        await tx1
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(
              eq(issues.id, issueId),
              eq(issues.companyId, fixture.companyId),
            ),
          )
          .for("update");
        issueLockedResolve();
        await issueFenceGate;
        const mirrored = await issueService(tx1 as unknown as Db).addComment(
          issueId,
          "Concurrent Board comment while settlement holds endpoint FOR UPDATE",
          { userId: "owner-user" },
          { authorType: "user", mirrorToSlack: true },
          tx1,
        );
        const bindings = await slackBoardReplyBindings(tx1 as unknown as Db, {
          companyId: fixture.companyId,
          issueId,
          agentId: fixture.assignedAgentId,
          userId: "owner-user",
          commentIds: [mirrored.id],
        });
        return { mirrored, bindings };
      });

      await issueLocked;
      const settlePromise = settleExternalConversation(
        twoConnDb as unknown as Db,
        fixture.companyId,
        issueId,
      );
      await waitForLockWaiters(1);
      releaseIssueFence();

      const [{ mirrored, bindings }] = await Promise.all([
        tx1Promise,
        settlePromise,
      ]);
      expect(mirrored.id).toBeTruthy();
      expect(bindings).toEqual([
        {
          companyId: fixture.companyId,
          endpointId: endpoint.id,
          conversationId: conversation.id,
        },
      ]);

      const boardPub = (await service.publishBoardMessage(
        endpoint.id,
        conversation.id,
        "Explicit Board send for advisory lock barrier check",
        `t2f-board-${randomUUID()}`,
        "owner-user",
      )) as typeof chatPublications.$inferSelect;
      expect(boardPub.commentId).toBeTruthy();

      // 2. Barrier proof B: TxA holds authorizeTeamsBoardPublication (chat_endpoints
      // FOR SHARE -> chat-identity shared advisory lock -> chat_identity_links
      // FOR SHARE -> company_memberships FOR SHARE) while TxB calls
      // revokeIdentityLink. TxB blocks on the shared chat-identity advisory lock
      // without deadlocking, and subsequent authorizeTeamsBoardPublication returns false.
      const [currentEndpoint] = await db
        .select()
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, endpoint.id));
      let releaseAuthFence!: () => void;
      const authFenceGate = new Promise<void>((resolve) => {
        releaseAuthFence = resolve;
      });
      let authHeldResolve!: () => void;
      const authHeld = new Promise<void>((resolve) => {
        authHeldResolve = resolve;
      });

      const authTxPromise = twoConnDb.transaction(async (txA) => {
        const allowed = await authorizeTeamsBoardPublication(
          txA as unknown as Db,
          currentEndpoint!,
          conversation,
          boardPub,
        );
        authHeldResolve();
        await authFenceGate;
        return allowed;
      });

      await authHeld;
      const revokeService = (await import("../../services/chat-channels.js")).chatChannelService(
        twoConnDb as unknown as Db,
        {
          runtime: new FakeChatSdkRuntime() as unknown as ChatSdkRuntime,
          heartbeat: {
            wakeup: vi.fn(async () => null),
            cancelRun: vi.fn(async () => null),
          },
          publicBaseUrl: "https://paperclip.example",
        },
      );
      const revokePromise = revokeService.revokeLink(
        endpoint.id,
        principal.id,
      );
      await waitForLockWaiters(1);
      releaseAuthFence();

      const [allowedBeforeRevoke] = await Promise.all([
        authTxPromise,
        revokePromise,
      ]);
      expect(allowedBeforeRevoke).toBe(true);
      await revokeService.shutdown();

      const allowedAfterRevoke = await db.transaction((txAfter) =>
        authorizeTeamsBoardPublication(
          txAfter as unknown as Db,
          currentEndpoint!,
          conversation,
          boardPub,
        ),
      );
      expect(allowedAfterRevoke).toBe(false);
    } finally {
      await twoConnDb.$client.end();
    }
  });

  it("T3 + W2-4: enforces requireAtMention in Teams group chats and channel roots, allows unmentioned thread replies and DMs, and executes /new, new, <at>Bot</at> /new, <at>Bot</at> new, /close, /status, /stop", async () => {
    const fixture = await seedCompany();
    const { callbacks, endpoint, runtime, service, wakeup, cancelRun } =
      await configuredTeamsEndpoint(fixture);
    await db
      .update(chatEndpoints)
      .set({
        status: "active",
        activatedAt: new Date(),
        allowGroupChats: true,
        allowDirectMessages: true,
        requireAtMention: true,
      })
      .where(eq(chatEndpoints.id, endpoint.id));
    const configured = await service.get(endpoint.id);
    const botName = configured.botUsername ?? "Maya in Teams";
    const botEntity = {
      type: "mention",
      text: `<at>${botName}</at>`,
      mentioned: { id: `28:${configured.botExternalId}`, name: botName },
    };

    // 1. Group chat (`linear_group`) with requireAtMention: true
    const groupConvId = `19:group-controls-${randomUUID()}@thread.v2`;
    const groupThread = makeThread({
      channelId: teamsEncodedThreadId(groupConvId),
      id: teamsEncodedThreadId(groupConvId),
      isDM: false,
      name: "Core Team Group Chat",
    });

    const sendGroup = (
      id: string,
      rawText: string,
      parsedText: string,
      mentioned: boolean,
      isoTimestamp: string,
    ) =>
      deliverMessage({
        callbacks,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: groupThread.thread,
        message: makeMessage({
          id,
          text: parsedText,
          mentioned,
          raw: {
            id,
            type: "message",
            timestamp: isoTimestamp,
            text: rawText,
            conversation: {
              id: groupConvId,
              conversationType: "groupChat",
              tenantId: configured.providerAccountId,
            },
            channelData: { tenant: { id: configured.providerAccountId } },
            entities: mentioned ? [botEntity] : [],
          },
        }),
        trigger: mentioned ? "mention" : "subscribed_message",
      });

    // Unmentioned group chat message before task creation is filtered
    await sendGroup(
      "g-1",
      "hey team check staging",
      "hey team check staging",
      false,
      "2026-09-06T15:00:01.000Z",
    );
    expect(wakeup).not.toHaveBeenCalled();

    // Mentioned group chat message starts Task #1
    await sendGroup(
      "g-2",
      `<at>${botName}</at> audit staging logs`,
      `@${botName} audit staging logs`,
      true,
      "2026-09-06T15:00:02.000Z",
    );
    expect(wakeup).toHaveBeenCalledTimes(1);
    const [groupConv1] = await readChatConversationsByEndpointId(endpoint.id);
    expect(groupConv1?.sessionGeneration).toBe(1);

    // Unmentioned teammate chatter in the active group chat is STILL filtered while requireAtMention === true!
    await sendGroup(
      "g-3",
      "bob did you see my PR?",
      "bob did you see my PR?",
      false,
      "2026-09-06T15:00:03.000Z",
    );
    expect(wakeup).toHaveBeenCalledTimes(1);
    const filteredGroup = (await readChatDeliveriesByEndpointId(endpoint.id)).find(
      (row) => row.providerEventId.endsWith(":g-3"),
    );
    expect(filteredGroup).toMatchObject({
      state: "filtered",
      redactedError: "Message did not @mention the bot",
    });

    // <at>Bot</at> /status reports Task #1 status without starting a new wakeup
    const teamsTransport = runtime.endpoints.get(endpoint.id)!;
    teamsTransport.posts.length = 0;
    await sendGroup(
      "g-4",
      `<at>${botName}</at> /status`,
      `@${botName} /status`,
      true,
      "2026-09-06T15:00:04.000Z",
    );
    await service.processPendingPublications();
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(teamsTransport.posts.at(-1)?.text).toContain("— todo");

    // Link the Teams sender to owner-user so stopActiveConversationWork authorizes run cancellation
    await linkLifecycleFixtureActor({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      externalId: "U-EXTERNAL",
    });

    // Seed an active run on Task #1 and stop it with `<at>Bot</at> stop`
    const [activeRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        status: "running",
        contextSnapshot: { issueId: groupConv1!.issueId },
      })
      .returning();
    await sendGroup(
      "g-5",
      `<at>${botName}</at> stop`,
      `@${botName} stop`,
      true,
      "2026-09-06T15:00:05.000Z",
    );
    await service.processPendingPublications();
    expect(cancelRun).toHaveBeenCalledWith(
      activeRun!.id,
      "Stopped from chat",
      expect.objectContaining({ errorCode: "cancelled" }),
    );
    expect(teamsTransport.posts.at(-1)?.text).toContain("Stopped active work on");

    // `<at>Bot</at> new` (bare `new` after multi-word `<at>Maya in Teams</at>`) completes generation 1!
    await sendGroup(
      "g-6",
      `<at>${botName}</at> new`,
      `@${botName} new`,
      true,
      "2026-09-06T15:00:06.000Z",
    );
    await service.processPendingPublications();
    expect(teamsTransport.posts.at(-1)?.text).toBe(
      "Send your request to start a new Paperclip task.",
    );

    // Next `@mention` message passes `readChatControlChronology` and opens generation 2 with a distinct issue!
    await sendGroup(
      "g-7",
      `<at>${botName}</at> start second group task`,
      `@${botName} start second group task`,
      true,
      "2026-09-06T15:00:07.000Z",
    );
    expect(wakeup).toHaveBeenCalledTimes(2);
    const groupConvs = (await readChatConversationsByEndpointId(endpoint.id))
      .filter((c) => c.externalConversationId === groupThread.thread.channelId)
      .sort((a, b) => a.sessionGeneration - b.sessionGeneration);
    expect(groupConvs).toHaveLength(2);
    expect(groupConvs[0]?.state).toBe("completed");
    expect(groupConvs[1]?.sessionGeneration).toBe(2);
    expect(groupConvs[1]?.issueId).not.toBe(groupConvs[0]?.issueId);

    // 2. 1:1 DM allows unmentioned messages and bare `new` / `/close`
    const dmConvId = `a:dm-controls-${randomUUID()}`;
    const dmThread = makeThread({
      channelId: teamsEncodedThreadId(dmConvId),
      id: teamsEncodedThreadId(dmConvId),
      isDM: true,
      name: "1:1 DM",
    });
    const sendDm = (id: string, text: string, isoTimestamp: string) =>
      deliverMessage({
        callbacks,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: dmThread.thread,
        message: makeMessage({
          id,
          text,
          mentioned: false,
          raw: {
            id,
            type: "message",
            timestamp: isoTimestamp,
            text,
            conversation: {
              id: dmConvId,
              conversationType: "personal",
              tenantId: configured.providerAccountId,
            },
            channelData: { tenant: { id: configured.providerAccountId } },
          },
        }),
        trigger: "direct_message",
      });

    await sendDm("dm-1", "first personal request", "2026-09-06T15:01:01.000Z");
    expect(wakeup).toHaveBeenCalledTimes(3);
    await sendDm("dm-2", "close", "2026-09-06T15:01:02.000Z");
    await service.processPendingPublications();
    expect(teamsTransport.posts.at(-1)?.text).toBe(
      "This chat conversation is closed. Send another message to start a new task.",
    );
    await sendDm("dm-3", "second personal request", "2026-09-06T15:01:03.000Z");
    expect(wakeup).toHaveBeenCalledTimes(4);

    // 3. Channel thread (`native_thread`) requires @mention on root, allows unmentioned follow-up replies, reopens done tasks, and handles `/new` + `/status`
    const chanBaseId = `19:chan-controls-${randomUUID()}@thread.tacv2`;
    await db.insert(chatEndpointResources).values({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      type: "channel",
      providerResourceId: chanBaseId,
      label: "Deployments",
      availability: "available",
      enabled: true,
    });
    const chanRootId = "1740000020001";
    const chanThreadId = `${chanBaseId};messageid=${chanRootId}`;
    const chanThread = makeThread({
      channelId: teamsEncodedThreadId(chanBaseId),
      id: teamsEncodedThreadId(chanThreadId),
      isDM: false,
      name: "Deployments",
    });

    // Unmentioned channel root post is filtered
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: chanThread.thread,
      message: makeMessage({
        id: chanRootId,
        text: "unmentioned root post",
        mentioned: false,
        raw: {
          id: chanRootId,
          type: "message",
          timestamp: "2026-09-06T15:02:01.000Z",
          text: "unmentioned root post",
          conversation: {
            id: chanThreadId,
            conversationType: "channel",
            tenantId: configured.providerAccountId,
          },
          channelData: { tenant: { id: configured.providerAccountId } },
        },
      }),
      trigger: "unaddressed_message",
    });
    expect(wakeup).toHaveBeenCalledTimes(4);

    // Mentioned channel root creates task
    const chanRoot2Id = "1740000020002";
    const chanThread2Id = `${chanBaseId};messageid=${chanRoot2Id}`;
    const chanThread2 = makeThread({
      channelId: teamsEncodedThreadId(chanBaseId),
      id: teamsEncodedThreadId(chanThread2Id),
      isDM: false,
      name: "Deployments",
    });
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: chanThread2.thread,
      message: makeMessage({
        id: chanRoot2Id,
        text: `@${botName} cut release`,
        mentioned: true,
        raw: {
          id: chanRoot2Id,
          type: "message",
          timestamp: "2026-09-06T15:02:02.000Z",
          text: `<at>${botName}</at> cut release`,
          conversation: {
            id: chanThread2Id,
            conversationType: "channel",
            tenantId: configured.providerAccountId,
          },
          channelData: { tenant: { id: configured.providerAccountId } },
          entities: [botEntity],
        },
      }),
      trigger: "mention",
    });
    expect(wakeup).toHaveBeenCalledTimes(5);
    const chanConv = (await readChatConversationsByEndpointId(endpoint.id)).find(
      (c) => c.externalThreadId === chanThread2.thread.id,
    );
    expect(chanConv).toBeDefined();

    // `/new` inside a native channel thread gives guidance without breaking the thread binding
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: chanThread2.thread,
      message: makeMessage({
        id: "1740000020003",
        text: "/new",
        mentioned: false,
        raw: {
          id: "1740000020003",
          type: "message",
          timestamp: "2026-09-06T15:02:03.000Z",
          text: "/new",
          conversation: {
            id: chanThread2Id,
            conversationType: "channel",
            tenantId: configured.providerAccountId,
          },
          channelData: { tenant: { id: configured.providerAccountId } },
        },
      }),
      trigger: "subscribed_message",
    });
    await service.processPendingPublications();
    expect(teamsTransport.posts.at(-1)?.text).toContain(
      "stays bound to this Microsoft Teams thread",
    );

    // Mark channel thread issue `done`, then send an unmentioned follow-up reply in the thread -> reopens to `todo`!
    await db
      .update(issues)
      .set({ status: "done" })
      .where(eq(issues.id, chanConv!.issueId));
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: chanThread2.thread,
      message: makeMessage({
        id: "1740000020004",
        text: "follow-up without mention in subscribed channel thread",
        mentioned: false,
        raw: {
          id: "1740000020004",
          type: "message",
          timestamp: "2026-09-06T15:02:04.000Z",
          text: "follow-up without mention in subscribed channel thread",
          conversation: {
            id: chanThread2Id,
            conversationType: "channel",
            tenantId: configured.providerAccountId,
          },
          channelData: { tenant: { id: configured.providerAccountId } },
        },
      }),
      trigger: "subscribed_message",
    });
    expect(wakeup).toHaveBeenCalledTimes(6);
    expect((await readIssuesById(chanConv!.issueId))[0]?.status).toBe("todo");
  });

  it("W2-5: settles idle Teams tasks to in_review/waiting, projects idle external state, and auto-resumes on Teams follow-up", async () => {
    const fixture = await seedCompany();
    const {
      callbacks,
      endpoint,
      configured,
      service,
      thread,
      conversation,
      rootMessageId,
    } = await activeTeamsChannelConversation(fixture, "channel");

    const runId = randomUUID();
    await db
      .update(agentWakeupRequests)
      .set({ runId, status: "completed" })
      .where(eq(agentWakeupRequests.companyId, fixture.companyId));
    await db
      .update(issues)
      .set({
        status: "in_progress",
        executionRunId: null,
        executionState: { status: "pending" } as never,
      })
      .where(eq(issues.id, conversation.issueId));

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runtimeMode: "legacy",
      status: "running",
      contextSnapshot: await chatWakeContext({
        endpointId: endpoint.id,
        issueId: conversation.issueId,
        provider: "microsoft-teams",
        providerMessageId: rootMessageId,
      }),
    });
    await addSelectedChatFinal({
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      issueId: conversation.issueId,
      runId,
      body: "Here is the summary — let me know how you'd like to proceed.",
    });
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));
    await service.processPendingPublications();
    // Ensure receipt reaction removals are processed so no open actions/publications remain
    await service.processPendingReceiptReactions();

    // Pending review executionState blocks idle settlement
    expect(
      await pendingExternalConversationSettlement(
        db,
        fixture.companyId,
        conversation.issueId,
      ),
    ).toBe(false);

    // Clear executionState -> settles cleanly to in_review + waiting!
    await db
      .update(issues)
      .set({ executionState: null })
      .where(eq(issues.id, conversation.issueId));

    expect(
      await pendingExternalConversationSettlement(
        db,
        fixture.companyId,
        conversation.issueId,
      ),
    ).toBe(true);
    expect(
      await settleExternalConversation(
        db,
        fixture.companyId,
        conversation.issueId,
      ),
    ).toBe(true);

    const [settledIssue] = await db
      .select({
        status: issues.status,
        externalState: externalConversationStateSql(),
      })
      .from(issues)
      .where(eq(issues.id, conversation.issueId));
    expect(settledIssue).toEqual({
      status: "in_review",
      externalState: "waiting",
    });
    expect(await loadIdleExternalChatIssueIds(db, fixture.companyId)).toContain(
      conversation.issueId,
    );

    // Follow-up reply in Teams auto-resumes `in_review` -> `todo` and `waiting` -> `active`!
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      provider: "microsoft-teams",
      thread: thread.thread,
      message: makeMessage({
        id: "1740000030002",
        text: "Looks good, please proceed with option A",
        mentioned: false,
        raw: {
          id: "1740000030002",
          type: "message",
          timestamp: "2026-09-06T16:00:00.000Z",
          text: "Looks good, please proceed with option A",
          conversation: {
            id: `${conversation.externalConversationId};messageid=${rootMessageId}`,
            conversationType: "channel",
            tenantId: configured.providerAccountId,
          },
          channelData: { tenant: { id: configured.providerAccountId } },
        },
      }),
      trigger: "subscribed_message",
    });

    const [resumedIssue] = await readIssuesById(conversation.issueId);
    expect(resumedIssue?.status).toBe("todo");
    const [resumedConv] = await readChatConversationsByEndpointId(endpoint.id);
    expect(resumedConv?.state).toBe("active");

    // Settle remaining publications/actions/wakes and verify all idleChatHistoryChecks pass for this company
    await db
      .update(agentWakeupRequests)
      .set({ status: "completed", finishedAt: new Date() })
      .where(eq(agentWakeupRequests.companyId, fixture.companyId));
    await service.processPendingPublications();
    await service.processPendingReceiptReactions();
    for (const check of idleChatHistoryChecks) {
      if (check.reason === "chat_actions") {
        const actions = await db
          .select({ id: chatActions.id, status: chatActions.status })
          .from(chatActions)
          .where(eq(chatActions.companyId, fixture.companyId));
        for (const action of actions) {
          if (action.status === "processed" || action.status === "cancelled") {
            expect(await chatHistoryActionBlocks(db, action.id)).toBe(false);
          }
        }
      }
    }
  });

  it("T8: does not duplicate inbound Teams attachments on delivery recovery and revokes native attachment read/reuse after verified softDeleteMessage", async () => {
    const fixture = await seedCompany();
    const storage = createStorageService();
    const workspaceRoot = mkdtempSync(
      path.join(os.tmpdir(), "paperclip-teams-att-"),
    );
    let reader: NativeChatAttachmentReadScope | null = null;
    onTestFinished(async () => {
      await reader?.close();
      rmSync(workspaceRoot, { recursive: true, force: true });
    });

    const {
      callbacks,
      endpoint,
      runtime,
      service,
      wakeup,
    } = await configuredTeamsEndpoint(fixture, { storage: storage.storage });
    const configured = await service.get(endpoint.id);
    await db
      .update(chatEndpoints)
      .set({
        status: "active",
        activatedAt: new Date(),
        allowDirectMessages: true,
      })
      .where(eq(chatEndpoints.id, endpoint.id));

    const dmConvId = `19:group-att-${randomUUID()}@thread.v2`;
    await db
      .update(chatEndpoints)
      .set({ allowGroupChats: true })
      .where(eq(chatEndpoints.id, endpoint.id));
    const dmThread = makeThread({
      channelId: teamsEncodedThreadId(dmConvId),
      id: teamsEncodedThreadId(dmConvId),
      isDM: false,
      name: "Teams Attachment Group",
    });
    const aadObjectId = "00000000-0000-4000-8000-000000000888";
    const providerUserId = "29:teams-att-user";
    const messageId = "1740000080001";
    // Minimal 1x1 PNG so inline image attachment ingestion succeeds on non-DM Teams surfaces too
    const fileBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const fetchData = vi.fn(async () => fileBytes);
    const originalRaw = {
      id: messageId,
      type: "message",
      text: `<at>${configured.botUsername ?? "Maya in Teams"}</at> Review attached diagram`,
      timestamp: "2026-09-06T17:00:00.000Z",
      serviceUrl: TEAMS_SERVICE_URL,
      from: { id: providerUserId, aadObjectId, name: "Teams File Sender" },
      conversation: {
        id: dmConvId,
        conversationType: "groupChat",
        tenantId: configured.providerAccountId,
      },
      channelData: { tenant: { id: configured.providerAccountId } },
      entities: [
        {
          type: "mention",
          text: `<at>${configured.botUsername ?? "Maya in Teams"}</at>`,
          mentioned: {
            id: `28:${configured.botExternalId}`,
            name: configured.botUsername ?? "Maya in Teams",
          },
        },
      ],
    };
    const inboundAttachment: Attachment = {
      type: "image",
      name: "diagram.png",
      mimeType: "image/png",
      size: fileBytes.byteLength,
      fetchData,
    };
    const teamsRuntime = runtime.endpoints.get(endpoint.id)!;
    Object.assign(teamsRuntime, {
      fetchTeamsInlineImage: vi.fn(async () => fileBytes),
      rehydrateAttachment: vi.fn(() => inboundAttachment),
    });
    vi.spyOn(teamsRuntime, "attachmentRecoveryDescriptor").mockReturnValue({
      version: 1,
      provider: "microsoft-teams",
      attachment: {
        type: "image",
        name: "diagram.png",
        mimeType: "image/png",
        size: fileBytes.byteLength,
      },
      locator: { kind: "teams_inline_image" } as never,
    });

    // Fail thread.subscribe() once right after task mutation & attachment commit, then recover delivery -> must NOT duplicate attachment!
    vi.spyOn(dmThread.thread, "subscribe").mockRejectedValueOnce(
      new Error("transient subscribe failure after attachment commit"),
    );
    await expect(
      deliverMessage({
        callbacks,
        endpointId: endpoint.id,
        provider: "microsoft-teams",
        thread: dmThread.thread,
        message: makeMessage({
          id: messageId,
          text: `@${configured.botUsername ?? "Maya in Teams"} Review attached diagram`,
          mentioned: true,
          userId: providerUserId,
          attachments: [inboundAttachment],
          raw: originalRaw,
        }),
        trigger: "mention",
      }),
    ).rejects.toThrow("transient subscribe failure after attachment commit");

    const [conversation] = await service.listConversations(endpoint.id);
    expect(conversation).toBeDefined();

    const attachmentsBeforeRecovery = await db
      .select()
      .from(issueAttachments)
      .where(eq(issueAttachments.issueId, conversation!.issueId));
    expect(attachmentsBeforeRecovery).toHaveLength(1);
    const attachment = attachmentsBeforeRecovery[0]!;

    const [delivery] = await readChatDeliveriesByEndpointId(endpoint.id);
    expect(delivery?.state).toBe("retry");
    await db
      .update(chatDeliveries)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(chatDeliveries.id, delivery!.id));
    await service.processPendingDeliveries();
    expect(
      (await readChatDeliveriesByEndpointId(endpoint.id))[0]?.state,
    ).toBe("processed");
    expect(
      await db
        .select()
        .from(issueAttachments)
        .where(eq(issueAttachments.issueId, conversation!.issueId)),
    ).toHaveLength(1);

    const linkedPrincipalId = await linkLifecycleFixtureActor({
      companyId: fixture.companyId,
      endpointId: endpoint.id,
      externalId: aadObjectId,
    });

    // Verify native tool gateway can list & read the Teams attachment before deletion
    const runId = randomUUID();
    const binding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      issueId: conversation!.issueId,
      runId,
    };
    await db.insert(heartbeatRuns).values({
      id: runId,
      ...binding,
      nativeIssueId: conversation!.issueId,
      runtimeMode: "native",
      status: "running",
      contextSnapshot: {
        ...(await chatWakeContext({
          endpointId: endpoint.id,
          issueId: conversation!.issueId,
          provider: "microsoft-teams",
          providerMessageId: messageId,
        })),
        paperclipHarnessCheckedOut: true,
        paperclipWake: {
          reason: "External chat message received",
          externalChatProvider: "microsoft-teams",
          checkedOutByHarness: true,
          issue: { id: conversation!.issueId, workMode: "standard" },
          commentIds: [attachment.issueCommentId!],
        },
      },
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.companyId, fixture.companyId));
    await db
      .update(issues)
      .set({ executionRunId: runId, status: "in_progress" })
      .where(eq(issues.id, conversation!.issueId));

    reader = new NativeChatAttachmentReadScope({
      db: db as unknown as Db,
      binding,
      workspaceRoot,
      executionTargetKind: "local",
      storage: storage.storage,
    });
    const authority = new PaperclipRunnerToolAuthority(db as unknown as Db, {
      ...binding,
      workspaceRoot,
      storage: storage.storage,
      chatAttachmentReadScope: reader,
    });
    const selection = {
      sourceCommentId: attachment.issueCommentId!,
      attachmentId: attachment.id,
    };
    await expect(
      authority.execute({
        tool: "list_chat_attachments",
        callId: "teams-before-delete",
        arguments: { sourceCommentId: selection.sourceCommentId },
      }),
    ).resolves.toMatchObject({
      attachments: [expect.objectContaining(selection)],
    });

    // Revoke identity link, deliver verified Teams softDeleteMessage webhook, then re-link identity:
    // source deletion must permanently revoke native attachment read & reuse!
    await db
      .update(chatIdentityLinks)
      .set({
        status: "revoked",
        paperclipUserId: null,
        revokedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(chatIdentityLinks.endpointId, endpoint.id),
          eq(chatIdentityLinks.principalId, linkedPrincipalId),
        ),
      );

    const deleteResponse = await service.handleWebhook(
      endpoint.publicId,
      "microsoft-teams",
      new Request("https://paperclip.example/microsoft-teams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...originalRaw,
          type: "messageDelete",
          text: undefined,
          timestamp: "2026-09-06T17:02:00.000Z",
          channelData: {
            eventType: "softDeleteMessage",
            tenant: { id: configured.providerAccountId },
          },
        }),
      }),
    );
    expect(deleteResponse.ok).toBe(true);

    await db
      .update(chatIdentityLinks)
      .set({
        status: "linked",
        paperclipUserId: "owner-user",
        revokedAt: null,
        confirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(chatIdentityLinks.endpointId, endpoint.id),
          eq(chatIdentityLinks.principalId, linkedPrincipalId),
        ),
      );

    await expect(
      authority.execute({
        tool: "reuse_chat_attachment",
        callId: "teams-deleted-reuse",
        arguments: {
          ...selection,
          idempotencyKey: "teams-deleted-reuse",
          title: "Must stay denied",
        },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_source_denied");
    await expect(
      authority.execute({
        tool: "read_chat_attachment",
        callId: "teams-deleted-read",
        arguments: selection,
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_source_denied");
    await expect(
      authority.execute({
        tool: "list_chat_attachments",
        callId: "teams-after-delete",
        arguments: { sourceCommentId: selection.sourceCommentId },
      }),
    ).resolves.toEqual({
      attachments: [],
      nextCursor: null,
      complete: true,
    });
  });
});
