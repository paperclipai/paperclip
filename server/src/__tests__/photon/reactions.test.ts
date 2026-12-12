import { describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@photon-ai/advanced-imessage";
import type { Db } from "@paperclipai/db";
import {
  fromPhotonReaction,
  toPhotonReaction,
} from "../../services/photon/adapter.js";
import { createPhotonEvents } from "../../services/chat-channels/imessage-photon/events.js";
import { createInboundReactions } from "../../services/chat-channels/reactions.js";
import { photonFixture } from "./fixture.js";

function makeEventsHarness() {
  const f = photonFixture();
  const handleReaction = vi.fn().mockResolvedValue(undefined);
  const handleSdkMessage = vi.fn().mockResolvedValue(undefined);
  const fakeThread = { id: "thread-1" };
  const emptySelect = () => ({
    from: () => ({
      where: () => ({
        limit: () => Promise.resolve([]),
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(resolve([])),
      }),
    }),
  });
  const fakeDb = {
    select: emptySelect,
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        select: emptySelect,
        insert: () => ({
          values: () => ({
            onConflictDoUpdate: async () => undefined,
          }),
        }),
      }),
    ),
  } as unknown as Db;

  const endpoint = {
    id: "ep-1",
    companyId: "co-1",
    connectionId: "conn-1",
    provider: "imessage-photon",
    status: "active",
    botExternalId: "+15550009999",
    setup: { step: "complete", runtimeGeneration: 1 },
    capabilities: { reactions: true },
    createdAt: new Date(Date.now() - 60_000),
  };
  const context = {
    generation: 1,
    credentialFingerprint: "fp-1",
    endpointRuntime: {
      getProviderAdapter: () => f.adapter,
      thread: vi.fn(() => fakeThread),
    },
  };

  const { handlePhotonEvent } = createPhotonEvents(fakeDb, {
    runtimeCallbackRecord: vi.fn().mockResolvedValue({ endpoint, connection: {} }),
    runtimeCallbackEndpoint: vi.fn().mockResolvedValue(endpoint),
    invalidateRuntime: vi.fn().mockResolvedValue(true),
    ownsRetiringRuntime: vi.fn().mockReturnValue(false),
    ensurePrincipal: vi.fn(),
    requireCurrentExternalActionAuthorization: vi.fn(),
    isExternalActionAuthorizationChange: vi.fn().mockReturnValue(false),
    scheduleMessageProcessing: vi.fn(),
    processPendingPublications: vi.fn().mockResolvedValue(undefined),
    questionResponses: { deliver: vi.fn() },
    redactError: (e) => String(e),
    renewDiscordGatewayOwnershipForMessageAdmission: vi
      .fn()
      .mockResolvedValue({ kind: "owned" }),
    handleSdkMessage,
    handleReaction,
  });

  return { f, handlePhotonEvent, handleReaction, handleSdkMessage, context, fakeThread };
}

describe("iMessage Photon two-way tapback reactions", () => {
  it("maps outbound Paperclip reactions to Photon SettableMessageReaction and calls setReaction", async () => {
    expect(toPhotonReaction("eyes")).toEqual({ kind: "emoji", emoji: "👀" });
    expect(toPhotonReaction("thumbs_up")).toEqual({ kind: "like" });
    expect(toPhotonReaction("heart")).toEqual({ kind: "love" });
    expect(toPhotonReaction("🔥")).toEqual({ kind: "emoji", emoji: "🔥" });
    expect(fromPhotonReaction({ kind: "like" })).toEqual({
      name: "thumbs_up",
      rawEmoji: "👍",
    });
    expect(fromPhotonReaction({ kind: "love" })).toEqual({
      name: "heart",
      rawEmoji: "❤️",
    });
    expect(fromPhotonReaction({ kind: "emoji", emoji: "👀" })).toEqual({
      name: "eyes",
      rawEmoji: "👀",
    });
    expect(fromPhotonReaction({ kind: "unknown" })).toBeNull();

    const f = photonFixture();
    const setReaction = vi.fn().mockResolvedValue(undefined);
    (f.adapter.client.messages as unknown as { setReaction: typeof setReaction }).setReaction = setReaction;
    const threadId = f.adapter.encodeThreadId({
      lineId: "line",
      chatGuid: "iMessage;-;+15555550101",
      isGroup: false,
    });
    await f.adapter.addReaction(threadId, "msg-react-1", "eyes");
    await f.adapter.removeReaction(threadId, "msg-react-1", "eyes");
    expect(setReaction).toHaveBeenNthCalledWith(
      1,
      "iMessage;-;+15555550101",
      "msg-react-1",
      { kind: "emoji", emoji: "👀" },
      true,
    );
    expect(setReaction).toHaveBeenNthCalledWith(
      2,
      "iMessage;-;+15555550101",
      "msg-react-1",
      { kind: "emoji", emoji: "👀" },
      false,
    );
  });

  it("forwards inbound message.reactionAdded and message.reactionRemoved to handleReaction without starting message work", async () => {
    const h = makeEventsHarness();
    const baseEvent = {
      sequence: 10,
      chatGuid: "iMessage;-;+15555550101",
      messageGuid: "msg-target-1",
      isFromMe: false,
      occurredAt: new Date(),
      actor: { address: "+15555550101", service: "iMessage" },
      reaction: { kind: "like" as const },
    };

    await h.handlePhotonEvent(
      "ep-1",
      { ...baseEvent, type: "message.reactionAdded" } as unknown as LiveEvent,
      h.context as never,
    );
    await h.handlePhotonEvent(
      "ep-1",
      { ...baseEvent, sequence: 11, type: "message.reactionRemoved" } as unknown as LiveEvent,
      h.context as never,
    );

    expect(h.handleSdkMessage).not.toHaveBeenCalled();
    expect(h.handleReaction).toHaveBeenCalledTimes(2);
    expect(h.handleReaction).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        provider: "imessage-photon",
        endpointId: "ep-1",
        event: expect.objectContaining({
          thread: h.fakeThread,
          messageId: "msg-target-1",
          emoji: { name: "thumbs_up" },
          rawEmoji: "👍",
          added: true,
          user: expect.objectContaining({
            userId: "iMessage:+15555550101",
            isMe: false,
          }),
        }),
      }),
      h.context,
    );
    expect(h.handleReaction).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        event: expect.objectContaining({
          messageId: "msg-target-1",
          added: false,
        }),
      }),
      h.context,
    );
  });

  it("ignores self reactions, non-iMessage actors, and unknown reaction kinds", async () => {
    const h = makeEventsHarness();
    const base = {
      sequence: 20,
      chatGuid: "iMessage;-;+15555550101",
      messageGuid: "msg-target-2",
      occurredAt: new Date(),
      type: "message.reactionAdded" as const,
    };

    await h.handlePhotonEvent(
      "ep-1",
      {
        ...base,
        isFromMe: true,
        actor: { address: "+15550009999", service: "iMessage" },
        reaction: { kind: "like" },
      } as unknown as LiveEvent,
      h.context as never,
    );
    await h.handlePhotonEvent(
      "ep-1",
      {
        ...base,
        sequence: 21,
        isFromMe: false,
        actor: { address: "+15555550101", service: "SMS" },
        reaction: { kind: "like" },
      } as unknown as LiveEvent,
      h.context as never,
    );
    await h.handlePhotonEvent(
      "ep-1",
      {
        ...base,
        sequence: 22,
        isFromMe: false,
        actor: { address: "+15555550101", service: "iMessage" },
        reaction: { kind: "unknown" },
      } as unknown as LiveEvent,
      h.context as never,
    );

    expect(h.handleReaction).not.toHaveBeenCalled();
    expect(h.handleSdkMessage).not.toHaveBeenCalled();
  });

  it("accepts inbound Photon reactions in createInboundReactions even when an older endpoint row has capabilities.reactions=false", async () => {
    const legacyEndpoint = {
      id: "ep-legacy",
      companyId: "co-1",
      provider: "imessage-photon" as const,
      status: "active" as const,
      capabilities: { reactions: false },
    };
    const ensurePrincipal = vi.fn().mockResolvedValue({
      principal: { id: "pr-1", kind: "user", isBot: false },
      userId: "user-1",
      linkedDenied: false,
    });
    const queryTail = {
      orderBy: () => queryTail,
      limit: () => Promise.resolve([]),
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(resolve([])),
    };
    const innerJoin = vi.fn(() => ({
      where: () => queryTail,
    }));
    const selectChain = () => ({
      from: () => ({
        innerJoin,
        where: () => queryTail,
      }),
    });
    const fakeDb = {
      select: selectChain,
      selectDistinct: selectChain,
    } as unknown as Db;

    const { handleReaction } = createInboundReactions(fakeDb, {
      runtimeCallbackRecord: vi.fn().mockResolvedValue({ endpoint: legacyEndpoint }),
      ensurePrincipal,
    } as never);

    await handleReaction(
      {
        provider: "imessage-photon",
        endpointId: "ep-legacy",
        event: {
          thread: { id: "thread-1" },
          threadId: "thread-1",
          messageId: "msg-legacy-1",
          emoji: { name: "thumbs_up" },
          rawEmoji: "👍",
          added: true,
          user: {
            userId: "iMessage:+15555550101",
            userName: "+15555550101",
            fullName: "+15555550101",
            isBot: false,
            isMe: false,
          },
        } as never,
      },
      { generation: 1, credentialFingerprint: "fp-1" } as never,
    );

    // Reaching the conversation lookup (innerJoin) proves the catalog capability fallback allowed the reaction past the capability guard.
    expect(innerJoin).toHaveBeenCalled();
  });
});
