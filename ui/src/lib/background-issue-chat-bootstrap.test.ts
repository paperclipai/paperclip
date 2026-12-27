// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL } from "./issue-detail-preload-events";
import {
  adoptHardLoadChatBootstrap,
  CHAT_BOOTSTRAP_SHARE_DEADLINE_MS,
  getAdoptedEarlyAgentChatBootstrap,
  loadIssueChatBootstraps,
  resetIssueChatBootstrapsForTest,
  scheduleBackgroundIssueChatBootstrap,
  type ChatBootstrapItem,
  type EarlyAgentChatBootstrapPayload,
} from "./issue-chat-bootstrap";
import { queryKeys } from "./queryKeys";

const chatBootstrap = vi.hoisted(() => vi.fn());
vi.mock("@/api/issues", () => ({ issuesApi: { chatBootstrap } }));

function makeBootstrapItem(identifier: string, companyId = "company-1"): ChatBootstrapItem {
  const num = Number(identifier.split("-")[1] ?? 1);
  const id = `00000000-0000-4000-8000-${String(num).padStart(12, "0")}`;
  return {
    ref: identifier,
    issue: {
      id,
      identifier,
      companyId,
      title: `Task ${identifier}`,
      status: "todo",
      priority: "medium",
      workMode: "standard",
      projectId: null,
      parentId: null,
      description: null,
      assigneeAgentId: null,
      assigneeUserId: null,
      executionRunId: null,
      issueNumber: num,
      requestDepth: 0,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    } as Issue,
    recentComments: { comments: [], hasMore: false, oldestCommentId: null, latestCommentId: null },
    commentInputFacts: [],
    recentActivity: [],
    recentRuns: [],
    interactions: [],
    attachments: [],
    liveRuns: [],
    activeRun: null,
  };
}

function makeEarlyPayload(overrides: Partial<EarlyAgentChatBootstrapPayload> = {}): EarlyAgentChatBootstrapPayload {
  const boot = makeBootstrapItem("ABC-55");
  const userId = overrides.userId ?? "user-1";
  const chatIssue = {
    ...boot.issue,
    companyId: "company-1",
    conversationAgentId: "agent-codie",
    conversationUserId: userId,
  } as Issue;
  return {
    companyId: "company-1",
    userId,
    agentRef: "codie",
    agent: { id: "agent-codie", companyId: "company-1", name: "Codie", urlKey: "codie" } as never,
    chat: chatIssue,
    bootstrap: { ...boot, ref: chatIssue.id, issue: chatIssue },
    ...overrides,
  };
}

describe("background chat-bootstrap scheduler with early agent-chat bootstrap", () => {
  let client: QueryClient;

  beforeEach(() => {
    resetIssueChatBootstrapsForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
    chatBootstrap.mockReset().mockResolvedValue({ items: [] });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    resetIssueChatBootstrapsForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
    client.clear();
  });

  it("excludes the early-bootstrapped active chat from background warmup even when session resolves after bootstrap settles", async () => {
    const payload = makeEarlyPayload({ userId: "user-late-session" });
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "DEMO",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };

    adoptHardLoadChatBootstrap(client);
    const handle = getAdoptedEarlyAgentChatBootstrap(client, "DEMO", "codie");
    await handle!.promise;

    // Session resolves after early bootstrap settles and one key is invalidated.
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-late-session" } });
    await client.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(payload.chat!.id) });

    await loadIssueChatBootstraps(
      client,
      "company-1",
      [
        { id: payload.chat!.id, identifier: payload.chat!.identifier },
        { id: "other-chat-id", identifier: "ABC-99" },
      ],
      { background: true },
    );

    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    expect(chatBootstrap).toHaveBeenCalledWith("company-1", ["other-chat-id"]);
  });

  it("defers coordinated background chat-bootstrap while early agent-chat bootstrap is in flight and during initial settle", async () => {
    vi.useFakeTimers();
    const payload = makeEarlyPayload({ userId: "user-1" });
    let resolveEarly!: (value: EarlyAgentChatBootstrapPayload | null) => void;
    const earlyPromise = new Promise<EarlyAgentChatBootstrapPayload | null>((resolve) => {
      resolveEarly = resolve;
    });
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "DEMO",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: earlyPromise,
    };

    adoptHardLoadChatBootstrap(client);
    const stop = scheduleBackgroundIssueChatBootstrap(client, {
      companyId: "company-1",
      priority: "sidebar",
      getTargets: () => [
        { id: payload.chat!.id, identifier: payload.chat!.identifier },
        { id: "cold-other-id", identifier: "ABC-77" },
      ],
    });

    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(chatBootstrap).not.toHaveBeenCalled();

      resolveEarly(payload);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(chatBootstrap).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_000);
      expect(chatBootstrap).toHaveBeenCalledTimes(1);
      expect(chatBootstrap).toHaveBeenCalledWith("company-1", ["cold-other-id"]);
    } finally {
      stop();
    }
  });

  it("recovers background chat-bootstrap preloads when an early agent-chat bootstrap stalls past the share deadline", async () => {
    vi.useFakeTimers();
    const neverSettlingEarly = new Promise<EarlyAgentChatBootstrapPayload | null>(() => {});
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "DEMO",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: neverSettlingEarly,
    };

    adoptHardLoadChatBootstrap(client);
    const stop = scheduleBackgroundIssueChatBootstrap(client, {
      companyId: "company-1",
      priority: "sidebar",
      getTargets: () => [{ id: "cold-after-stall", identifier: "ABC-88" }],
    });

    try {
      await vi.advanceTimersByTimeAsync(CHAT_BOOTSTRAP_SHARE_DEADLINE_MS - 500);
      expect(chatBootstrap).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(4_000);
      expect(chatBootstrap).toHaveBeenCalledTimes(1);
      expect(chatBootstrap).toHaveBeenCalledWith("company-1", ["cold-after-stall"]);
    } finally {
      stop();
    }
  });
});
