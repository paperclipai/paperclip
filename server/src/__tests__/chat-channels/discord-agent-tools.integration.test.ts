import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import {
  chatActions,
  chatConversations,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatPublications,
  heartbeatRuns,
  issueComments,
  issues,
  toolActionRequests,
  toolCatalogEntries,
} from "@paperclipai/db";
import {
  authorizeSandboxCallbackBridgeRequestWithRoutes,
  HTTP2_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST,
} from "@paperclipai/adapter-utils/sandbox-callback-bridge";
import { DISCORD_TOOLS } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { errorHandler } from "../../middleware/index.js";
import { discordToolRoutes } from "../../routes/discord-tools.js";
import {
  discordPublicationAllowed,
} from "../../services/connectors/discord-access.js";
import {
  discordBotCatalogIsCurrent,
  syncDiscordBotTools,
} from "../../services/connectors/discord-catalog.js";
import {
  discordExplicitPublicationDuplicate,
} from "../../services/connectors/discord-publication.js";
import {
  executeDiscordTool,
  executeGovernedDiscordTool,
} from "../../services/connectors/discord.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { createToolGatewayService } from "../../services/tool-gateway.js";
import { chatHistoryActionBlocks } from "../helpers/chat-history-proof.js";
import { createChatChannelHarness } from "./harness.js";
import {
  boardActor,
  describeEmbeddedPostgres,
  uniqueDiscordApplicationId,
  type TestDb,
} from "./providers.js";

const VIEW_CHANNEL = 1n << 10n;
const READ_MESSAGE_HISTORY = 1n << 16n;
// Full bot permission bitmask required by Discord setup verification
// (View Channels, Send Messages, Create Public Threads, Send Messages in Threads,
// Read Message History, Add Reactions, Embed Links, Attach Files).
const FULL_BOT_PERMS = "309237763136";
const READ_ONLY_PERMS = String(VIEW_CHANNEL | READ_MESSAGE_HISTORY);

type MockDiscordState = {
  guildId: string;
  botId: string;
  requesterId: string;
  otherUserId: string;
  requesterRoles: string[];
  botRoles: string[];
  roles: Array<{ id: string; permissions: string }>;
  channels: Record<string, {
    id: string;
    guild_id?: string;
    name?: string;
    type: number;
    parent_id?: string | null;
    permission_overwrites?: Array<{ id: string; type: number; allow: string; deny: string }>;
    recipients?: Array<{ id: string; username?: string }>;
  }>;
  messagesByChannel: Record<string, Array<{
    id: string;
    channel_id: string;
    content: string;
    timestamp: string;
    author: { id: string; username: string; bot?: boolean };
    attachments?: Array<{ id: string; filename: string; url: string; content_type?: string; size?: number }>;
  }>>;
  privateThreadMembers: Record<string, Set<string>>;
  dmChannelId: string;
  cdnBodies: Record<string, { body: string; contentType: string }>;
  cdnSawAuthHeader: boolean;
  postCalls: Array<{ channelId: string; content: string }>;
  deleteCalls: Array<{ channelId: string; messageId: string }>;
  unpinCalls: Array<{ channelId: string; messageId: string }>;
  nextPostBehavior?: () => Promise<Response> | Response;
};

function createMockDiscordFetch(state: MockDiscordState): typeof globalThis.fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);

    if (url.hostname === "cdn.discordapp.com" || url.hostname === "media.discordapp.net") {
      if (headers.has("authorization")) {
        state.cdnSawAuthHeader = true;
      }
      const entry = state.cdnBodies[url.toString()];
      if (!entry) return new Response("Not Found", { status: 404 });
      return new Response(entry.body, {
        status: 200,
        headers: { "content-type": entry.contentType },
      });
    }

    if (url.origin !== "https://discord.com") {
      return new Response("Forbidden host", { status: 403 });
    }

    const p = url.pathname;
    const json = (body: unknown, status = 200, extraHeaders?: Record<string, string>) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...extraHeaders },
      });

    if (p === "/api/v10/users/@me" && method === "GET") {
      return json({
        id: state.botId,
        username: `maya-${state.botId.slice(-6)}`,
        global_name: "Maya",
        bot: true,
      });
    }
    if (p === "/api/v10/oauth2/applications/@me" && method === "GET") {
      return json({ id: state.botId, name: "Maya", flags: 1 << 18 });
    }
    if (p === `/api/v10/guilds/${state.guildId}` && method === "GET") {
      return json({ id: state.guildId, name: "Paperclip Guild" });
    }
    if (p === `/api/v10/guilds/${state.guildId}/roles` && method === "GET") {
      return json(state.roles);
    }
    if (p === `/api/v10/guilds/${state.guildId}/members/${state.botId}` && method === "GET") {
      return json({ user: { id: state.botId, username: "maya", bot: true }, roles: state.botRoles });
    }
    if (p === `/api/v10/guilds/${state.guildId}/members/${state.requesterId}` && method === "GET") {
      return json({ user: { id: state.requesterId, username: "alex" }, roles: state.requesterRoles });
    }
    if (p === `/api/v10/guilds/${state.guildId}/channels` && method === "GET") {
      return json(Object.values(state.channels).filter((c) => c.guild_id === state.guildId && c.type !== 12));
    }
    if (p === `/api/v10/guilds/${state.guildId}/threads/active` && method === "GET") {
      return json({
        threads: Object.values(state.channels).filter((c) => c.guild_id === state.guildId && c.type === 12),
        members: [],
      });
    }
    if (p === "/api/v10/users/@me/channels" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { recipient_id?: string };
      if (body.recipient_id === state.requesterId) {
        return json({
          id: state.dmChannelId,
          type: 1,
          recipients: [{ id: state.requesterId, username: "alex" }],
        });
      }
      return json({ message: "Cannot open DM" }, 403);
    }

    const threadMemberMatch = p.match(/^\/api\/v10\/channels\/(\d+)\/thread-members\/(\d+)$/);
    if (threadMemberMatch && method === "GET") {
      const [, threadId, userId] = threadMemberMatch;
      if (state.privateThreadMembers[threadId]?.has(userId)) {
        return json({ id: threadId, user_id: userId });
      }
      return json({ message: "Unknown Member", code: 10007 }, 404);
    }

    const channelMatch = p.match(/^\/api\/v10\/channels\/(\d+)$/);
    if (channelMatch && method === "GET") {
      const ch = state.channels[channelMatch[1]];
      return ch ? json(ch) : json({ message: "Unknown Channel" }, 404);
    }

    const messagesMatch = p.match(/^\/api\/v10\/channels\/(\d+)\/messages$/);
    if (messagesMatch && method === "GET") {
      return json(state.messagesByChannel[messagesMatch[1]] ?? []);
    }
    if (messagesMatch && method === "POST") {
      if (state.nextPostBehavior) {
        const fn = state.nextPostBehavior;
        state.nextPostBehavior = undefined;
        return await fn();
      }
      const channelId = messagesMatch[1];
      const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string };
      const msgId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const created = {
        id: msgId,
        channel_id: channelId,
        content: body.content ?? "",
        timestamp: new Date().toISOString(),
        author: { id: state.botId, username: "maya", bot: true },
      };
      state.postCalls.push({ channelId, content: created.content });
      state.messagesByChannel[channelId] = [created, ...(state.messagesByChannel[channelId] ?? [])];
      return json(created);
    }

    const singleMsgMatch = p.match(/^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)$/);
    if (singleMsgMatch) {
      const [, channelId, messageId] = singleMsgMatch;
      const list = state.messagesByChannel[channelId] ?? [];
      const found = list.find((m) => m.id === messageId);
      if (method === "GET") {
        return found ? json(found) : json({ message: "Unknown Message" }, 404);
      }
      if (method === "DELETE") {
        if (!found) return json({ message: "Unknown Message" }, 404);
        state.deleteCalls.push({ channelId, messageId });
        state.messagesByChannel[channelId] = list.filter((m) => m.id !== messageId);
        return new Response(null, { status: 204 });
      }
    }

    const pinMatch = p.match(/^\/api\/v10\/channels\/(\d+)\/pins\/(\d+)$/);
    if (pinMatch && method === "DELETE") {
      state.unpinCalls.push({ channelId: pinMatch[1], messageId: pinMatch[2] });
      return new Response(null, { status: 204 });
    }

    return json({ message: `Unhandled mock route: ${method} ${p}` }, 404);
  }) as unknown as typeof globalThis.fetch;
}

describeEmbeddedPostgres("chat channels: discord agent tools", () => {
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
    readChatEndpointsById,
    configuredDiscordEndpoint,
    createService,
  } = h;

  async function seedDiscordScenario(opts: {
    allowDirectMessages?: boolean;
    requesterRoles?: string[];
    privateThreadMembers?: string[];
    originChannel?: "public" | "restricted";
  } = {}) {
    const fixture = await seedCompany();
    const guildId = "1457808928258658549";
    const botId = uniqueDiscordApplicationId();
    const requesterId = "444444444444444444";
    const otherUserId = "555555555555555555";
    const publicChannelId = "333333333333333333";
    const disabledReadChannelId = "333333333333333334";
    const restrictedChannelId = "333333333333333335";
    const privateThreadId = "333333333333333336";
    const dmChannelId = "333333333333333337";
    const otherDmChannelId = "333333333333333338";
    const botRoleId = "222222222222222222";
    const restrictedRoleId = "222222222222222223";

    const state: MockDiscordState = {
      guildId,
      botId,
      requesterId,
      otherUserId,
      botRoles: [botRoleId],
      requesterRoles: opts.requesterRoles ?? [],
      roles: [
        { id: guildId, permissions: READ_ONLY_PERMS }, // @everyone
        { id: botRoleId, permissions: FULL_BOT_PERMS },
        { id: restrictedRoleId, permissions: READ_ONLY_PERMS },
      ],
      channels: {
        [publicChannelId]: {
          id: publicChannelId,
          guild_id: guildId,
          name: "agent-lab",
          type: 0,
        },
        [disabledReadChannelId]: {
          id: disabledReadChannelId,
          guild_id: guildId,
          name: "general-read-only",
          type: 0,
        },
        [restrictedChannelId]: {
          id: restrictedChannelId,
          guild_id: guildId,
          name: "exec-private",
          type: 0,
          permission_overwrites: [
            { id: guildId, type: 0, allow: "0", deny: String(VIEW_CHANNEL) },
            { id: botRoleId, type: 0, allow: FULL_BOT_PERMS, deny: "0" },
            { id: restrictedRoleId, type: 0, allow: READ_ONLY_PERMS, deny: "0" },
          ],
        },
        [privateThreadId]: {
          id: privateThreadId,
          guild_id: guildId,
          name: "secret-thread",
          type: 12,
          parent_id: publicChannelId,
        },
        [dmChannelId]: {
          id: dmChannelId,
          type: 1,
          recipients: [{ id: requesterId, username: "alex" }],
        },
        [otherDmChannelId]: {
          id: otherDmChannelId,
          type: 1,
          recipients: [{ id: otherUserId, username: "bob" }],
        },
      },
      messagesByChannel: {
        [publicChannelId]: [
          {
            id: "900000000000000001",
            channel_id: publicChannelId,
            content: "Hello public channel",
            timestamp: "2026-04-01T10:00:00.000Z",
            author: { id: requesterId, username: "alex" },
            attachments: [
              {
                id: "800000000000000001",
                filename: "notes.txt",
                url: "https://cdn.discordapp.com/attachments/333/800/notes.txt",
                content_type: "text/plain; charset=utf-8",
                size: 18,
              },
              {
                id: "800000000000000002",
                filename: "evil.txt",
                url: "https://evil.example.com/notes.txt",
                content_type: "text/plain",
                size: 12,
              },
            ],
          },
          {
            id: "900000000000000002",
            channel_id: publicChannelId,
            content: "Bot authored message",
            timestamp: "2026-04-01T10:01:00.000Z",
            author: { id: botId, username: "maya", bot: true },
          },
        ],
        [disabledReadChannelId]: [
          {
            id: "900000000000000010",
            channel_id: disabledReadChannelId,
            content: "Readable even though responses are disabled",
            timestamp: "2026-04-01T10:00:00.000Z",
            author: { id: requesterId, username: "alex" },
          },
        ],
        [restrictedChannelId]: [
          {
            id: "900000000000000020",
            channel_id: restrictedChannelId,
            content: "Confidential exec roadmap",
            timestamp: "2026-04-01T10:00:00.000Z",
            author: { id: requesterId, username: "alex" },
          },
        ],
        [privateThreadId]: [
          {
            id: "900000000000000030",
            channel_id: privateThreadId,
            content: "Private thread note",
            timestamp: "2026-04-01T10:00:00.000Z",
            author: { id: requesterId, username: "alex" },
          },
        ],
        [dmChannelId]: [
          {
            id: "900000000000000040",
            channel_id: dmChannelId,
            content: "Direct message secret",
            timestamp: "2026-04-01T10:00:00.000Z",
            author: { id: requesterId, username: "alex" },
          },
        ],
        [otherDmChannelId]: [
          {
            id: "900000000000000050",
            channel_id: otherDmChannelId,
            content: "Bob private DM",
            timestamp: "2026-04-01T10:00:00.000Z",
            author: { id: otherUserId, username: "bob" },
          },
        ],
      },
      privateThreadMembers: {
        [privateThreadId]: new Set(opts.privateThreadMembers ?? []),
      },
      dmChannelId,
      cdnBodies: {
        "https://cdn.discordapp.com/attachments/333/800/notes.txt": {
          body: "hello from discord",
          contentType: "text/plain; charset=utf-8",
        },
      },
      cdnSawAuthHeader: false,
      postCalls: [],
      deleteCalls: [],
      unpinCalls: [],
    };

    const mockFetch = createMockDiscordFetch(state);
    const prevFetch = globalThis.fetch;
    vi.stubGlobal("fetch", mockFetch);
    onTestFinished(() => {
      vi.stubGlobal("fetch", prevFetch);
    });

    const { service } = createService(undefined, mockFetch);
    const endpoint = await service.create(
      fixture.companyId,
      {
        provider: "discord",
        assignedAgentId: fixture.assignedAgentId,
        name: "Maya in Discord",
      },
      "owner-user",
    );
    await service.configure(
      endpoint.id,
      {
        action: "configure",
        credentials: {
          applicationId: botId,
          botToken: `discord-secret-${botId}`,
          guildId,
        },
      },
      "owner-user",
    );
    await db
      .update(chatEndpoints)
      .set({
        status: "active",
        botExternalId: botId,
        allowDirectMessages: opts.allowDirectMessages ?? false,
      })
      .where(eq(chatEndpoints.id, endpoint.id));

    // Enable only publicChannelId in Allowed Channels; leave disabledReadChannelId disabled.
    await db
      .update(chatEndpointResources)
      .set({ enabled: true })
      .where(
        and(
          eq(chatEndpointResources.endpointId, endpoint.id),
          eq(chatEndpointResources.providerResourceId, publicChannelId),
        ),
      );
    await db
      .update(chatEndpointResources)
      .set({ enabled: false })
      .where(
        and(
          eq(chatEndpointResources.endpointId, endpoint.id),
          eq(chatEndpointResources.providerResourceId, disabledReadChannelId),
        ),
      );

    // Link owner-user to requesterId
    const [principal] = await db
      .insert(chatExternalPrincipals)
      .values({
        companyId: fixture.companyId,
        provider: "discord",
        providerAccountId: guildId,
        externalId: requesterId,
        displayName: "Alex",
      })
      .returning();
    const [link] = await db
      .insert(chatIdentityLinks)
      .values({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        principalId: principal.id,
        paperclipUserId: "owner-user",
        status: "linked",
        confirmedAt: new Date(),
      })
      .returning();

    // Create task + active run + originating Discord conversation
    const [issue] = await db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        title: "Investigate Discord thread",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: fixture.assignedAgentId,
        createdByUserId: "owner-user",
      })
      .returning();
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        invocationSource: "assignment",
        status: "running",
        responsibleUserId: "owner-user",
        contextSnapshot: { issueId: issue.id },
      })
      .returning();
    await initializeRunIdentity(db, {
      companyId: fixture.companyId,
      runId: run.id,
      issueId: issue.id,
      responsibleUserId: "owner-user",
      cause: "instruction",
    });
    const originId =
      opts.originChannel === "restricted" ? restrictedChannelId : publicChannelId;
    const [conversation] = await db
      .insert(chatConversations)
      .values({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        issueId: issue.id,
        externalConversationId: originId,
        externalThreadId: `discord:${guildId}:${originId}`,
        externalLabel: opts.originChannel === "restricted" ? "#exec-private" : "#agent-lab",
      })
      .returning();

    const [endpointRow] = await readChatEndpointsById(endpoint.id);
    await db.transaction((tx) => syncDiscordBotTools(tx, endpointRow!, "owner-user", true));

    const binding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      issueId: issue.id,
      runId: run.id,
      endpointId: endpoint.id,
    };

    return {
      fixture,
      endpoint: endpointRow!,
      service,
      state,
      mockFetch,
      principal,
      link,
      issue,
      run,
      conversation,
      binding,
      ids: {
        guildId,
        botId,
        requesterId,
        otherUserId,
        publicChannelId,
        disabledReadChannelId,
        restrictedChannelId,
        privateThreadId,
        dmChannelId,
        otherDmChannelId,
        restrictedRoleId,
      },
    };
  }

  it("syncs Discord catalog entries once and preserves operator Off policy across refreshes", async () => {
    const fixture = await seedCompany();
    const { endpoint } = await configuredDiscordEndpoint(fixture);
    const [endpointRow] = await readChatEndpointsById(endpoint.id);

    expect(await discordBotCatalogIsCurrent(db, endpointRow!)).toBe(false);
    await db.transaction((tx) => syncDiscordBotTools(tx, endpointRow!, "owner-user", true));
    expect(await discordBotCatalogIsCurrent(db, endpointRow!)).toBe(true);

    const postTool = DISCORD_TOOLS.find((t) => t.name === "discord_post_message")!;
    const staleHash = createHash("sha256").update("stale").digest("hex");
    const reviewedAt = new Date("2026-10-01T12:00:00Z");

    await db
      .update(toolCatalogEntries)
      .set({
        description: "Stale description",
        versionHash: staleHash,
        schemaHash: staleHash,
        status: "removed",
        reviewedByUserId: "owner-user",
        reviewedAt,
      })
      .where(
        and(
          eq(toolCatalogEntries.connectionId, endpoint.connectionId),
          eq(toolCatalogEntries.toolName, postTool.name),
        ),
      );

    expect(await discordBotCatalogIsCurrent(db, endpointRow!)).toBe(false);
    await db.transaction((tx) => syncDiscordBotTools(tx, endpointRow!, "other-admin", true));
    expect(await discordBotCatalogIsCurrent(db, endpointRow!)).toBe(true);

    const [refreshed] = await db
      .select()
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.connectionId, endpoint.connectionId),
          eq(toolCatalogEntries.toolName, postTool.name),
        ),
      );
    expect(refreshed).toMatchObject({
      description: postTool.description,
      status: "removed",
      reviewedByUserId: "owner-user",
      reviewedAt,
    });
  });

  it("enforces live requester channel overwrites, private-thread membership, cross-user DM block, and Allowed Channels read vs write", async () => {
    const { endpoint, binding, state, mockFetch, ids } = await seedDiscordScenario({
      allowDirectMessages: false,
      requesterRoles: [],
      privateThreadMembers: [],
    });

    const call = (tool: string, args: Record<string, unknown>) =>
      executeDiscordTool(db, binding, tool, args, { fetchImpl: mockFetch });

    // 1. Restricted guild channel denied for requester lacking role overwrite (even though bot has access)
    await expect(
      call("discord_history", { channel: ids.restrictedChannelId }),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_requester_missing_permissions" }),
    });

    // 2. Private thread (type 12) denied when requester is not a thread member
    await expect(
      call("discord_thread", { channel: ids.privateThreadId }),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_requester_not_in_private_thread" }),
    });

    // 3. Other user's DM is NEVER accessible
    await expect(
      call("discord_history", { channel: ids.otherDmChannelId }),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_other_user_dm_forbidden" }),
    });

    // 4. discord_open_dm requires allowDirectMessages
    await expect(
      call("discord_open_dm", { idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_dm_disabled" }),
    });

    // 5. Allowed Channels controls writes, NOT reads: disabledReadChannelId is readable, but writes fail closed
    const readDisabled = await call("discord_history", { channel: ids.disabledReadChannelId });
    expect(readDisabled).toMatchObject({
      channel: ids.disabledReadChannelId,
      messages: [expect.objectContaining({ content: "Readable even though responses are disabled" })],
    });
    await expect(
      call("discord_post_message", {
        channel: ids.disabledReadChannelId,
        text: "Should fail",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_channel_responses_disabled" }),
    });

    // 6. Granting private thread membership allows read and records discord_private_source
    state.privateThreadMembers[ids.privateThreadId] = new Set([ids.requesterId]);
    const threadRes = await call("discord_thread", { channel: ids.privateThreadId });
    expect(threadRes).toMatchObject({
      channel: ids.privateThreadId,
      isPrivateSource: true,
      messages: [expect.objectContaining({ content: "Private thread note" })],
    });
    const taints = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "discord_private_source"),
        ),
      );
    expect(taints).toHaveLength(1);
    expect(await chatHistoryActionBlocks(db, taints[0].id)).toBe(false);
  });

  it("enforces discord_private_source taint boundary across both explicit tool writes and automatic chat publications", async () => {
    const { endpoint, fixture, issue, binding, mockFetch, ids } = await seedDiscordScenario({
      allowDirectMessages: true,
      requesterRoles: ["222222222222222223"],
    });

    // Reading restricted guild channel (@everyone lacks VIEW_CHANNEL) records durable taint
    const history = await executeDiscordTool(
      db,
      binding,
      "discord_history",
      { channel: ids.restrictedChannelId },
      { fetchImpl: mockFetch },
    );
    expect(history).toMatchObject({
      channel: ids.restrictedChannelId,
      isPrivateSource: true,
      messages: [expect.objectContaining({ content: "Confidential exec roadmap" })],
    });

    // Explicit write to public channel is blocked to prevent exfiltration
    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_post_message",
        {
          channel: ids.publicChannelId,
          text: "Leaking exec roadmap",
          idempotencyKey: randomUUID(),
        },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_private_research_boundary" }),
    });

    // Automatic chat publication to public channel is also blocked
    const publicPubAllowed = await discordPublicationAllowed(
      db,
      fixture.companyId,
      endpoint.id,
      issue.id,
      `discord:${ids.guildId}:${ids.publicChannelId}`,
      false,
    );
    expect(publicPubAllowed).toBe(false);

    // Automatic chat publication to the exact restricted source channel is allowed
    const sameSourceAllowed = await discordPublicationAllowed(
      db,
      fixture.companyId,
      endpoint.id,
      issue.id,
      `discord:${ids.guildId}:${ids.restrictedChannelId}`,
      false,
    );
    expect(sameSourceAllowed).toBe(true);

    // Automatic chat publication to requester 1:1 DM is allowed
    const dmPubAllowed = await discordPublicationAllowed(
      db,
      fixture.companyId,
      endpoint.id,
      issue.id,
      `discord:@me:${ids.dmChannelId}`,
      true,
    );
    expect(dmPubAllowed).toBe(true);

    // Opening requester's own 1:1 DM is allowed under taint
    const dmRes = await executeDiscordTool(
      db,
      binding,
      "discord_open_dm",
      { idempotencyKey: randomUUID() },
      { fetchImpl: mockFetch },
    );
    expect(dmRes).toMatchObject({
      state: "delivered",
      receipt: expect.objectContaining({
        channel: ids.dmChannelId,
        recipientId: ids.requesterId,
      }),
    });
  });

  it("reads inline UTF-8 text from verified Discord CDN without sending bot auth, and returns metadata-only for non-CDN hosts", async () => {
    const { binding, state, mockFetch, ids } = await seedDiscordScenario();

    const cdnRes = await executeDiscordTool(
      db,
      binding,
      "discord_file",
      {
        channel: ids.publicChannelId,
        messageId: "900000000000000001",
        attachmentId: "800000000000000001",
      },
      { fetchImpl: mockFetch },
    );
    expect(cdnRes).toMatchObject({
      attachmentId: "800000000000000001",
      filename: "notes.txt",
      content: "hello from discord",
    });
    expect(state.cdnSawAuthHeader).toBe(false);

    const nonCdnRes = await executeDiscordTool(
      db,
      binding,
      "discord_file",
      {
        channel: ids.publicChannelId,
        messageId: "900000000000000001",
        attachmentId: "800000000000000002",
      },
      { fetchImpl: mockFetch },
    );
    expect(nonCdnRes).toMatchObject({
      attachmentId: "800000000000000002",
      content: null,
      limitation: expect.stringContaining("cdn.discordapp.com"),
    });
  });

  it("blocks tool calls immediately after mid-run identity link revocation", async () => {
    const { binding, link, mockFetch, ids } = await seedDiscordScenario();

    // Succeeds before revocation
    const before = await executeDiscordTool(
      db,
      binding,
      "discord_channels",
      {},
      { fetchImpl: mockFetch },
    );
    expect(before).toMatchObject({ guildId: ids.guildId });

    // Revoke link mid-run
    await db
      .update(chatIdentityLinks)
      .set({ status: "revoked", revokedAt: new Date() })
      .where(eq(chatIdentityLinks.id, link.id));

    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_channels",
        {},
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("handles definite 429 Retry-After, suppresses duplicate auto-replies, proves idle-sleep silence, and fences uncertain transport errors", async () => {
    const { endpoint, fixture, issue, run, conversation, binding, state, mockFetch, ids } =
      await seedDiscordScenario();
    const idempotencyKey = randomUUID();

    // 1. Definite 429 Retry-After
    state.nextPostBehavior = () =>
      new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: 0.05 }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "0.05" },
      });

    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_post_message",
        {
          channel: ids.publicChannelId,
          text: "Posted after retry",
          idempotencyKey,
        },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({
      status: 429,
      details: expect.objectContaining({ code: "discord_rate_limited" }),
    });

    // Wait for retry_after window and retry through the governed tool-gateway with the same idempotencyKey
    await new Promise((r) => setTimeout(r, 80));
    const gatewayPosted = await executeGovernedDiscordTool(
      db,
      binding,
      "discord_post_message",
      {
        channel: ids.publicChannelId,
        text: "Posted after retry",
        idempotencyKey,
      },
    );
    const posted = (gatewayPosted.result as { data: { actionId: string; state: string; receipt: Record<string, unknown> } }).data;
    expect(posted).toMatchObject({
      state: "delivered",
      receipt: expect.objectContaining({ channel: ids.publicChannelId }),
    });
    expect(state.postCalls).toHaveLength(1);

    // Inspect receipt via discord_delivery and verify idle-sleep proof passes
    const delivery = await executeDiscordTool(
      db,
      binding,
      "discord_delivery",
      { actionId: posted.actionId },
      { fetchImpl: mockFetch },
    );
    expect(delivery).toMatchObject({
      actionId: posted.actionId,
      state: "delivered",
    });

    const writeActions = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "discord_tool_write"),
        ),
      );
    expect(writeActions).toHaveLength(1);
    expect(await chatHistoryActionBlocks(db, writeActions[0].id)).toBe(false);

    // Duplicate automatic final reply to the same originating conversation is suppressed
    const [comment] = await db
      .insert(issueComments)
      .values({
        companyId: fixture.companyId,
        issueId: issue.id,
        authorAgentId: fixture.assignedAgentId,
        createdByRunId: run.id,
        body: "Posted after retry",
      })
      .returning();
    const [pub] = await db
      .insert(chatPublications)
      .values({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        conversationId: conversation.id,
        issueId: issue.id,
        commentId: comment.id,
        idempotencyKey: `pub-${randomUUID()}`,
        state: "pending",
        payload: { text: "Posted after retry" },
      })
      .returning();
    const dup = await discordExplicitPublicationDuplicate(db, pub);
    expect(dup).toBe("delivered");

    // Uncertain transport error fences the idempotencyKey so retries do not blindly resend
    const uncertainKey = randomUUID();
    state.nextPostBehavior = () => {
      throw new Error("socket hang up");
    };
    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_post_message",
        {
          channel: ids.publicChannelId,
          text: "Uncertain message",
          idempotencyKey: uncertainKey,
        },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({ status: 503 });

    const uncertainRows = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "discord_tool_write"),
          eq(chatActions.status, "uncertain"),
        ),
      );
    expect(uncertainRows).toHaveLength(1);

    const uncertainDelivery = await executeDiscordTool(
      db,
      binding,
      "discord_delivery",
      { actionId: uncertainRows[0].id },
      { fetchImpl: mockFetch },
    );
    expect(uncertainDelivery).toMatchObject({ state: "uncertain" });
  });

  it("enforces Paperclip approval gate on discord_delete_message (bot-only) and discord_unpin_message, executing after approval even post-run", async () => {
    const { endpoint, fixture, issue, run, binding, state, mockFetch, ids } =
      await seedDiscordScenario();
    const gateway = createToolGatewayService(db);

    // Direct invocation without approval fails closed
    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_delete_message",
        {
          channel: ids.publicChannelId,
          messageId: "900000000000000002",
          idempotencyKey: randomUUID(),
        },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_approval_required" }),
    });

    // Deleting a non-bot message fails closed even when approved (while run is active)
    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_delete_message",
        {
          channel: ids.publicChannelId,
          messageId: "900000000000000001",
          idempotencyKey: randomUUID(),
        },
        { fetchImpl: mockFetch, approvedByPolicy: true },
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_not_bot_message" }),
    });

    // discord_unpin_message also requires approval
    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_unpin_message",
        {
          channel: ids.publicChannelId,
          messageId: "900000000000000002",
          idempotencyKey: randomUUID(),
        },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: expect.objectContaining({ code: "discord_approval_required" }),
    });

    // Gateway invocation queues approval request (409) for discord_delete_message
    const deleteKey = randomUUID();
    const session = await gateway.createSession(binding);
    await expect(
      gateway.executeTool({
        sessionToken: session.token,
        timeoutMs: 120_000,
        tool: `discord-bot.${endpoint.id}:discord_delete_message`,
        parameters: {
          channel: ids.publicChannelId,
          messageId: "900000000000000002",
          idempotencyKey: deleteKey,
        },
        idempotencyKey: deleteKey,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(state.deleteCalls).toHaveLength(0);

    // Mark the run completed before the human approves
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run.id));

    const [reqRow] = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, fixture.companyId));
    expect(reqRow).toBeTruthy();

    const approved = await gateway.approveActionRequest({
      companyId: fixture.companyId,
      actionRequestId: reqRow.id,
      actor: { userId: "owner-user", canApproveFormalApproval: true },
    });
    expect(approved.status).toBe("executed");
    expect(state.deleteCalls).toEqual([
      { channelId: ids.publicChannelId, messageId: "900000000000000002" },
    ]);
  });

  it("exposes CLI HTTP bridge route, sandbox callback allowlist parity, and capabilities endpoint", async () => {
    const { endpoint, fixture, issue, run, ids } = await seedDiscordScenario();

    // Sandbox callback bridge allowlist parity
    expect(
      authorizeSandboxCallbackBridgeRequestWithRoutes(
        {
          method: "POST",
          path: `/api/companies/${fixture.companyId}/discord/tasks/${issue.id}/tools`,
        },
        HTTP2_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST,
      ),
    ).toBeNull();

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.header("x-test-actor") === "agent") {
        req.actor = {
          type: "agent",
          agentId: fixture.assignedAgentId,
          companyId: fixture.companyId,
          runId: run.id,
          source: "agent_jwt",
        };
      } else {
        req.actor = boardActor(fixture.companyId);
      }
      next();
    });
    app.use("/api", discordToolRoutes(db));
    app.use(errorHandler);

    // Capabilities endpoint for board user
    const capsRes = await request(app)
      .get(`/api/companies/${fixture.companyId}/discord/endpoints/${endpoint.id}/capabilities`)
      .expect(200);
    expect(capsRes.body).toMatchObject({
      botTokenAvailable: true,
      guildVerified: true,
      messageContentIntentEnabled: true,
      checkedChannel: { id: ids.publicChannelId, name: "#agent-lab" },
    });

    // CLI HTTP bridge rejects board actor and accepts bound agent actor
    await request(app)
      .post(`/api/companies/${fixture.companyId}/discord/tasks/${issue.id}/tools`)
      .send({ tool: "discord_channels", arguments: {} })
      .expect(403);

    const toolRes = await request(app)
      .post(`/api/companies/${fixture.companyId}/discord/tasks/${issue.id}/tools`)
      .set("x-test-actor", "agent")
      .send({ tool: "discord_channels", arguments: {} })
      .expect(200);
    expect(toolRes.body).toMatchObject({
      status: "completed",
      result: expect.objectContaining({
        data: expect.objectContaining({ guildId: ids.guildId }),
      }),
    });
  });

  it("blocks private-start write exfiltration without prior read, rejects conflicting endpointId, and enforces cross-endpoint taint", async () => {
    const { endpoint, fixture, issue, run, ids, mockFetch } =
      await seedDiscordScenario({
        originChannel: "restricted",
        requesterRoles: ["222222222222222223"],
      });

    const binding = {
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      runId: run.id,
      issueId: issue.id,
      endpointId: endpoint.id,
    };

    // Conflicting endpointId selector is rejected even before authority lookup
    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_channels",
        { endpointId: randomUUID() },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "discord_endpoint_mismatch" },
    });

    // Private-start task cannot post to a public channel even without calling a read tool first
    await expect(
      executeDiscordTool(
        db,
        binding,
        "discord_post_message",
        {
          channel: ids.publicChannelId,
          text: "Attempting to exfiltrate private-start task directly",
          idempotencyKey: randomUUID(),
        },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "discord_private_research_boundary" },
    });

    // Cross-endpoint taint: a different Discord endpoint cannot publish on behalf of a tainted task
    expect(
      await discordPublicationAllowed(
        db,
        fixture.companyId,
        randomUUID(),
        issue.id,
        `discord:channel:${ids.restrictedChannelId}`,
        true,
      ),
    ).toBe(false);
  });
});
