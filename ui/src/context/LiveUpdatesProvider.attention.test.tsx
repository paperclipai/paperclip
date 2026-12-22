// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";

const { pushToast, companySelection, routeSelection } = vi.hoisted(() => ({
  pushToast: vi.fn(),
  companySelection: { id: "company-1" },
  routeSelection: { pathname: "/DEMO/decisions", search: "" },
}));
const { sessionRead, healthRead } = vi.hoisted(() => ({
  sessionRead: vi.fn(),
  healthRead: vi.fn(),
}));
vi.mock("./CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: companySelection.id,
    selectedCompany: { id: companySelection.id },
  }),
}));
vi.mock("./ToastContext", () => ({ useToastActions: () => ({ pushToast }) }));
vi.mock("../lib/router", () => ({ useLocation: () => routeSelection }));
vi.mock("../api/auth", () => ({ authApi: { getSession: sessionRead } }));
vi.mock("../api/health", () => ({ healthApi: { get: healthRead } }));

import {
  LiveUpdatesProvider,
  __liveUpdatesTestUtils,
} from "./LiveUpdatesProvider";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY = "company-1";
const ACTOR = { userId: "viewer", agentId: null };
const ATTENTION_THROTTLE_MS = 5_000;

class MockSocket {
  static instances: MockSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<{ type: string; revision?: number }> = [];
  constructor() {
    MockSocket.instances.push(this);
  }
  send(encoded: string) {
    this.sent.push(JSON.parse(encoded));
  }
  close() {
    this.readyState = 3;
  }
}

function makeLiveEvent(
  type: LiveEvent["type"],
  payload: Record<string, unknown>,
  companyId = COMPANY,
): LiveEvent {
  return {
    id: Math.floor(Math.random() * 100_000),
    companyId,
    type,
    createdAt: new Date().toISOString(),
    payload,
  };
}

function makeGate() {
  return {
    cooldownHits: new Map<string, number[]>(),
    suppressUntil: 0,
    observedRunOutcomes: new Set<string>(),
  };
}

describe("LiveUpdatesProvider attention & scoped chat invalidations", () => {
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    companySelection.id = COMPANY;
    routeSelection.pathname = "/DEMO/decisions";
    routeSelection.search = "";
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    sessionRead.mockReset().mockResolvedValue({
      user: { id: "viewer" },
      session: { id: "session-1", userId: "viewer" },
    });
    healthRead.mockReset().mockResolvedValue({ deploymentMode: "authenticated" });
    MockSocket.instances = [];
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    client.setQueryData(queryKeys.auth.session, {
      user: { id: "viewer" },
      session: { id: "session-1", userId: "viewer" },
    });
    client.setQueryData(queryKeys.health, { deploymentMode: "authenticated" });
  });

  afterEach(() => {
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("skips attention feed and history refetches on unrelated running/succeeded/cancelled heartbeat runs, but invalidates on failed runs or runs matching an active attention item", async () => {
    const feedKey = [...queryKeys.attention(COMPANY), "viewer", "mine", "coordinator", "pending"] as const;
    const historyKey = [...queryKeys.attention(COMPANY), "history", "recent", "mine"] as const;

    const feedData = {
      companyId: COMPANY,
      items: [
        {
          id: "attn-issue-1",
          sourceKind: "issue_thread_interaction",
          subject: { kind: "interaction", id: "int-1", metadata: { issueId: "tracked-issue" } },
          relatedIssue: { kind: "issue", id: "tracked-issue", identifier: "DEMO-10" },
        },
        {
          id: "attn-failed-agent",
          sourceKind: "failed_run",
          subject: { kind: "run", id: "run-failed-1", metadata: { agentId: "failed-agent", issueId: "failed-issue" } },
          relatedIssue: { kind: "issue", id: "failed-issue", identifier: "DEMO-11" },
        },
      ],
    };
    const feedRead = vi.fn(async () => feedData);
    const historyRead = vi.fn(async () => ({ items: [] }));

    const feedObs = new QueryObserver(client, { queryKey: feedKey, queryFn: feedRead, staleTime: Infinity });
    const historyObs = new QueryObserver(client, { queryKey: historyKey, queryFn: historyRead, staleTime: Infinity });
    const unsubFeed = feedObs.subscribe(() => {});
    const unsubHistory = historyObs.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(1);
    expect(historyRead).toHaveBeenCalledTimes(1);

    // Move past the initial 5s throttle window so any triggered invalidation fires immediately.
    await vi.advanceTimersByTimeAsync(ATTENTION_THROTTLE_MS + 100);

    const gate = makeGate();

    // Unrelated running, succeeded, and cancelled runs must NOT refetch attention feed or history.
    for (const status of ["running", "succeeded", "cancelled"] as const) {
      __liveUpdatesTestUtils.handleLiveEvent(
        client,
        COMPANY,
        "/DEMO/decisions",
        makeLiveEvent("heartbeat.run.status", {
          runId: `unrelated-run-${status}`,
          agentId: "other-agent",
          issueId: "unrelated-issue",
          status,
        }),
        () => null,
        gate,
        ACTOR,
      );
    }
    await vi.advanceTimersByTimeAsync(ATTENTION_THROTTLE_MS * 2);
    expect(feedRead).toHaveBeenCalledTimes(1);
    expect(historyRead).toHaveBeenCalledTimes(1);

    // A failed run (even for an unrelated issue) can create a failed_run attention item -> refetches feed, NOT history.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("heartbeat.run.status", {
        runId: "new-failed-run",
        agentId: "other-agent",
        issueId: "brand-new-issue",
        status: "failed",
      }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(2);
    expect(historyRead).toHaveBeenCalledTimes(1);

    // Advance past throttle window, then a succeeded run matching an active attention item's issueId DOES refetch feed, NOT history.
    await vi.advanceTimersByTimeAsync(ATTENTION_THROTTLE_MS + 100);
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("heartbeat.run.status", {
        runId: "recovery-run-1",
        agentId: "other-agent",
        issueId: "tracked-issue",
        status: "succeeded",
      }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(3);
    expect(historyRead).toHaveBeenCalledTimes(1);

    // Advance past throttle window, then a succeeded run matching a failed_run card's agentId DOES refetch feed, NOT history.
    await vi.advanceTimersByTimeAsync(ATTENTION_THROTTLE_MS + 100);
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("heartbeat.run.status", {
        runId: "recovery-run-2",
        agentId: "failed-agent",
        issueId: "another-issue",
        status: "succeeded",
      }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(4);
    expect(historyRead).toHaveBeenCalledTimes(1);

    unsubFeed();
    unsubHistory();
  });

  it("coalesces background issue.updated/created attention feed refetches with 5s throttle + awaitingSettle, skips attention/history and conversation_session_started, and keeps direct attention events immediate", async () => {
    const feedKey = [...queryKeys.attention(COMPANY), "viewer", "mine", "coordinator", "pending"] as const;
    const historyKey = [...queryKeys.attention(COMPANY), "history", "recent", "mine"] as const;

    const abortedSignals: boolean[] = [];
    let resolveSlowFeed!: (value: { items: unknown[] }) => void;

    const feedRead = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener("abort", () => abortedSignals.push(true));
      if (feedRead.mock.calls.length === 1) {
        return new Promise<{ items: unknown[] }>((resolve) => {
          resolveSlowFeed = resolve;
        });
      }
      return Promise.resolve({ items: [] });
    });
    const historyRead = vi.fn(async () => ({ items: [] }));

    const feedObs = new QueryObserver(client, { queryKey: feedKey, queryFn: feedRead, staleTime: Infinity });
    const historyObs = new QueryObserver(client, { queryKey: historyKey, queryFn: historyRead, staleTime: Infinity });
    const unsubFeed = feedObs.subscribe(() => {});
    const unsubHistory = historyObs.subscribe(() => {});

    // Initial slow mount read is in-flight.
    expect(feedRead).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(historyRead).toHaveBeenCalledTimes(1);

    const gate = makeGate();

    // issue.conversation_session_started must NOT invalidate attention feed or history.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("activity.logged", {
        entityType: "issue",
        entityId: "chat-1",
        action: "issue.conversation_session_started",
        actorType: "system",
        actorId: "conversation",
      }),
      () => null,
      gate,
      ACTOR,
    );

    // Burst of background issue.updated and issue.created while slow mount read is in-flight.
    for (let i = 0; i < 4; i += 1) {
      __liveUpdatesTestUtils.handleLiveEvent(
        client,
        COMPANY,
        "/DEMO/decisions",
        makeLiveEvent("activity.logged", {
          entityType: "issue",
          entityId: `bg-issue-${i}`,
          action: i % 2 === 0 ? "issue.updated" : "issue.created",
          actorType: "agent",
          actorId: "agent-1",
        }),
        () => null,
        gate,
        ACTOR,
      );
    }

    // Advance past 5s throttle while slow initial read is STILL in-flight: must NOT abort or overlap!
    await vi.advanceTimersByTimeAsync(ATTENTION_THROTTLE_MS);
    expect(abortedSignals).toHaveLength(0);
    expect(feedRead).toHaveBeenCalledTimes(1);
    expect(historyRead).toHaveBeenCalledTimes(1);

    // Slow initial read finishes -> deferred coalesced invalidation fires once for feed, 0 for history.
    resolveSlowFeed({ items: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(2);
    expect(historyRead).toHaveBeenCalledTimes(1);

    // Another background issue.updated 1s later is throttled (does NOT fire immediately).
    await vi.advanceTimersByTimeAsync(1_000);
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("activity.logged", {
        entityType: "issue",
        entityId: "bg-issue-5",
        action: "issue.updated",
        actorType: "agent",
        actorId: "agent-1",
      }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(feedRead).toHaveBeenCalledTimes(2);

    // Direct attention event (e.g. approval approved / question answered / inbox dismissed)
    // fires IMMEDIATELY (bypassing 5s throttle) and refreshes both feed and history,
    // superseding the pending background timer.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("activity.logged", {
        entityType: "approval",
        entityId: "approval-1",
        action: "approval.approved",
        actorType: "user",
        actorId: "viewer",
      }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(3);
    expect(historyRead).toHaveBeenCalledTimes(2);

    // Advancing past the old 5s background timer must NOT cause a duplicate refetch.
    await vi.advanceTimersByTimeAsync(ATTENTION_THROTTLE_MS + 500);
    expect(feedRead).toHaveBeenCalledTimes(3);
    expect(historyRead).toHaveBeenCalledTimes(2);

    unsubFeed();
    unsubHistory();
  });

  it("scopes chat decision-panel invalidations to matching chats while preserving child-task handoff updates and fallback safety", () => {
    const chat1Panels = ["chat-handoffs", "pending-questions", "decision-receipts"].map(
      (kind) => ["issues", kind, "chat-1", "viewer"] as const,
    );
    const chat2Panels = ["chat-handoffs", "pending-questions", "decision-receipts"].map(
      (kind) => ["issues", kind, "chat-2", "viewer"] as const,
    );

    const seedPanels = () => {
      client.setQueryData(chat1Panels[0]!, { pages: [{ items: [{ id: "child-1", identifier: "DEMO-1" }], nextCursor: null }], pageParams: [null] });
      client.setQueryData(chat1Panels[1]!, []);
      client.setQueryData(chat1Panels[2]!, { pages: [{ items: [], nextCursor: null }], pageParams: [null] });

      client.setQueryData(chat2Panels[0]!, { pages: [{ items: [{ id: "child-2", identifier: "DEMO-2" }], nextCursor: null }], pageParams: [null] });
      client.setQueryData(chat2Panels[1]!, []);
      client.setQueryData(chat2Panels[2]!, { pages: [{ items: [], nextCursor: null }], pageParams: [null] });
    };

    // 1. Child task handoff update for child-1 invalidates chat-1's panels, NOT chat-2's panels.
    seedPanels();
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      COMPANY,
      { entityType: "issue", entityId: "child-1", action: "issue.updated", actorType: "agent", actorId: "agent-1" },
      ACTOR,
    );
    expect(chat1Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([true, true, true]);
    expect(chat2Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([false, false, false]);

    // 2. Child task question asked (via details.conversationIssueId) updates parent chat-1, NOT chat-2.
    seedPanels();
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      COMPANY,
      {
        entityType: "issue",
        entityId: "new-child-of-chat-1",
        action: "issue.status_decision_recorded",
        actorType: "system",
        actorId: "native-status-committer",
        details: { conversationIssueId: "chat-1" },
      },
      ACTOR,
    );
    expect(chat1Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([true, true, true]);
    expect(chat2Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([false, false, false]);

    // 3. issue.conversation_session_started scopes strictly to chat-1 (and skips attention).
    seedPanels();
    const attentionFeedKey = [...queryKeys.attention(COMPANY), "viewer", "mine", "coordinator", "pending"] as const;
    client.setQueryData(attentionFeedKey, { items: [] });
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      COMPANY,
      { entityType: "issue", entityId: "chat-1", action: "issue.conversation_session_started" },
      ACTOR,
    );
    expect(chat1Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([true, true, true]);
    expect(chat2Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([false, false, false]);
    expect(client.getQueryState(attentionFeedKey)?.isInvalidated).toBe(false);

    // 4. Unrelated issue.created without a matching chat or subtask parent does NOT blindly invalidate all chats.
    seedPanels();
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      COMPANY,
      { entityType: "issue", entityId: "unrelated-task-other-team", action: "issue.created", actorType: "agent", actorId: "agent-1" },
      ACTOR,
    );
    expect(chat1Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([false, false, false]);
    expect(chat2Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([false, false, false]);

    // 5. New subtask with recentSubtaskParentIds matching chat-1 invalidates chat-1 only.
    seedPanels();
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      COMPANY,
      {
        entityType: "issue",
        entityId: "brand-new-subtask",
        action: "issue.created",
        actorType: "agent",
        actorId: "agent-1",
        recentSubtaskParentIds: ["chat-1"],
      },
      ACTOR,
    );
    expect(chat1Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([true, true, true]);
    expect(chat2Panels.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([false, false, false]);
  });

  it("cleans up pending throttled attention invalidation timers on provider unmount", async () => {
    vi.stubGlobal("WebSocket", MockSocket as unknown as typeof WebSocket);
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const feedRead = vi.fn(async () => ({ items: [] }));

    function AttentionView() {
      useQuery({
        queryKey: [...queryKeys.attention(COMPANY), "viewer", "mine", "coordinator", "pending"],
        queryFn: feedRead,
        staleTime: Infinity,
      });
      return null;
    }

    const container = document.createElement("div");
    const root: Root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <LiveUpdatesProvider>
            <AttentionView />
          </LiveUpdatesProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    const socket = MockSocket.instances.at(-1);
    expect(socket).toBeDefined();
    await act(async () => {
      socket!.onopen?.();
      await vi.advanceTimersByTimeAsync(1);
    });

    invalidateSpy.mockClear();

    // Deliver a background issue.updated right after mount (inside the 5s throttle window).
    await act(async () => {
      socket!.onmessage?.({
        data: JSON.stringify(
          makeLiveEvent("activity.logged", {
            entityType: "issue",
            entityId: "bg-issue-unmount",
            action: "issue.updated",
            actorType: "agent",
            actorId: "agent-1",
          }),
        ),
      });
    });

    // Unmount before the 5s timer fires.
    await act(async () => {
      root.unmount();
    });

    await vi.advanceTimersByTimeAsync(ATTENTION_THROTTLE_MS * 2);

    const attentionInvalidations = invalidateSpy.mock.calls.filter((call) => {
      const filters = call[0] as { queryKey?: readonly unknown[] } | undefined;
      return Array.isArray(filters?.queryKey) && filters.queryKey[0] === "attention";
    });
    expect(attentionInvalidations).toHaveLength(0);
  });

  it("prevents duplicate pending-questions, decision-receipts, and chat-handoffs fetches on initial WS open and unrelated company activity bursts", async () => {
    vi.stubGlobal("WebSocket", MockSocket as unknown as typeof WebSocket);
    const pendingQuestionsRead = vi.fn(async () => []);
    const decisionReceiptsRead = vi.fn(async () => ({ pages: [{ items: [], nextCursor: null }], pageParams: [null] }));
    const chatHandoffsRead = vi.fn(async () => ({
      pages: [{ items: [{ id: "linked-subtask-1", identifier: "DEMO-1" }], nextCursor: null }],
      pageParams: [null],
    }));

    function ChatPanelsView() {
      useQuery({
        queryKey: ["issues", "pending-questions", "chat-active", "viewer"],
        queryFn: pendingQuestionsRead,
        staleTime: Infinity,
      });
      useQuery({
        queryKey: ["issues", "decision-receipts", "chat-active", "viewer"],
        queryFn: decisionReceiptsRead,
        staleTime: Infinity,
      });
      useQuery({
        queryKey: ["issues", "chat-handoffs", "chat-active", "viewer"],
        queryFn: chatHandoffsRead,
        staleTime: Infinity,
      });
      return null;
    }

    const container = document.createElement("div");
    const root: Root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <LiveUpdatesProvider>
              <ChatPanelsView />
            </LiveUpdatesProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(pendingQuestionsRead).toHaveBeenCalledTimes(1);
      expect(decisionReceiptsRead).toHaveBeenCalledTimes(1);
      expect(chatHandoffsRead).toHaveBeenCalledTimes(1);

      const socket = MockSocket.instances.at(-1);
      expect(socket).toBeDefined();

      // 1. Initial healthy WebSocket open right after mount must NOT double-fetch fresh decision panels.
      await act(async () => {
        socket!.onopen?.();
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(pendingQuestionsRead).toHaveBeenCalledTimes(1);
      expect(decisionReceiptsRead).toHaveBeenCalledTimes(1);
      expect(chatHandoffsRead).toHaveBeenCalledTimes(1);

      // 2. A burst of unrelated company issue events (busy company with active runs) must NOT trigger duplicate fetches.
      await act(async () => {
        for (const [idx, action] of [
          "issue.updated",
          "issue.created",
          "issue.status_decision_recorded",
        ].entries()) {
          socket!.onmessage?.({
            data: JSON.stringify(
              makeLiveEvent("activity.logged", {
                entityType: "issue",
                entityId: `unrelated-task-${idx}`,
                action,
                actorType: "agent",
                actorId: "agent-other",
                recentSubtaskParentIds: [],
              }),
            ),
          });
        }
        // Unscoped direct-task question creation and company-wide approval during <2s startup coalesce past the freshness window.
        socket!.onmessage?.({
          data: JSON.stringify(
            makeLiveEvent("activity.logged", {
              entityType: "issue",
              entityId: "direct-task-first-question",
              action: "issue.thread_interaction_created",
              actorType: "agent",
              actorId: "agent-other",
              recentSubtaskParentIds: [],
            }),
          ),
        });
        socket!.onmessage?.({
          data: JSON.stringify(
            makeLiveEvent("activity.logged", {
              entityType: "approval",
              entityId: "approval-startup-1",
              action: "approval.created",
              actorType: "agent",
              actorId: "agent-other",
            }),
          ),
        });
        await vi.advanceTimersByTimeAsync(1_500);
      });
      expect(pendingQuestionsRead).toHaveBeenCalledTimes(1);
      expect(decisionReceiptsRead).toHaveBeenCalledTimes(1);
      expect(chatHandoffsRead).toHaveBeenCalledTimes(1);

      // Once the 2s freshness window elapses, the coalesced unscoped fallback fires once so direct-task questions are not missed.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });
      expect(pendingQuestionsRead).toHaveBeenCalledTimes(2);
      expect(decisionReceiptsRead).toHaveBeenCalledTimes(2);
      expect(chatHandoffsRead).toHaveBeenCalledTimes(2);

      // 3. An event targeting a tracked subtask of the visible chat invalidates immediately.
      await act(async () => {
        socket!.onmessage?.({
          data: JSON.stringify(
            makeLiveEvent("activity.logged", {
              entityType: "issue",
              entityId: "linked-subtask-1",
              action: "issue.updated",
              actorType: "agent",
              actorId: "agent-1",
            }),
          ),
        });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(pendingQuestionsRead).toHaveBeenCalledTimes(3);
      expect(decisionReceiptsRead).toHaveBeenCalledTimes(3);
      expect(chatHandoffsRead).toHaveBeenCalledTimes(3);

      // 4. issue.conversation_session_started on the visible chat invalidates immediately.
      await act(async () => {
        socket!.onmessage?.({
          data: JSON.stringify(
            makeLiveEvent("activity.logged", {
              entityType: "issue",
              entityId: "chat-active",
              action: "issue.conversation_session_started",
            }),
          ),
        });
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(pendingQuestionsRead).toHaveBeenCalledTimes(4);
      expect(decisionReceiptsRead).toHaveBeenCalledTimes(4);
      expect(chatHandoffsRead).toHaveBeenCalledTimes(4);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("never lets an older in-flight attention read hide a newer immediate approval event and cancels in-flight chat panels on session reset", async () => {
    const feedKey = [...queryKeys.attention(COMPANY), "viewer", "mine", "coordinator", "pending"] as const;
    const historyKey = [...queryKeys.attention(COMPANY), "history", "recent", "mine"] as const;
    const handoffsKey = ["issues", "chat-handoffs", "chat-1", "viewer"] as const;

    let resolveSlowFeed!: (value: { items: unknown[] }) => void;
    const feedRead = vi.fn(() => {
      if (feedRead.mock.calls.length === 1) {
        return new Promise<{ items: unknown[] }>((resolve) => {
          resolveSlowFeed = resolve;
        });
      }
      return Promise.resolve({ items: [{ id: "fresh-after-approval" }] });
    });
    const historyRead = vi.fn(async () => ({ items: [] }));

    let handoffAborted = false;
    let resolveOldHandoffs!: (value: unknown) => void;
    const handoffsRead = vi.fn(({ signal }: { signal: AbortSignal }) => {
      if (handoffsRead.mock.calls.length === 1) {
        signal.addEventListener("abort", () => {
          handoffAborted = true;
        });
        return new Promise((resolve) => {
          resolveOldHandoffs = resolve;
        });
      }
      return Promise.resolve({ pages: [{ items: [], nextCursor: null }], pageParams: [null] });
    });

    const unsubFeed = new QueryObserver(client, { queryKey: feedKey, queryFn: feedRead, staleTime: Infinity }).subscribe(() => {});
    const unsubHistory = new QueryObserver(client, { queryKey: historyKey, queryFn: historyRead, staleTime: Infinity }).subscribe(() => {});
    const unsubHandoffs = new QueryObserver(client, { queryKey: handoffsKey, queryFn: handoffsRead, staleTime: Infinity }).subscribe(() => {});

    expect(feedRead).toHaveBeenCalledTimes(1);
    expect(handoffsRead).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(historyRead).toHaveBeenCalledTimes(1);

    const gate = makeGate();

    // Background update enters awaitingSettle while slow feed read is still in flight.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("activity.logged", {
        entityType: "issue",
        entityId: "bg-1",
        action: "issue.updated",
        actorType: "agent",
        actorId: "agent-1",
      }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(ATTENTION_THROTTLE_MS);
    expect(feedRead).toHaveBeenCalledTimes(1);

    // Immediate approval arrives while the slow feed read is STILL in flight.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("activity.logged", {
        entityType: "approval",
        entityId: "approval-9",
        action: "approval.approved",
        actorType: "user",
        actorId: "viewer",
      }),
      () => null,
      gate,
      ACTOR,
    );

    // Now the older slow feed read settles: a fresh follow-up refetch MUST run for both feed and history!
    resolveSlowFeed({ items: [{ id: "stale-before-approval" }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(2);
    expect(historyRead).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(feedKey)).toEqual({ items: [{ id: "fresh-after-approval" }] });

    // Session reset during an in-flight chat-handoffs read cancels/restarts it so old-session rows cannot land.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("activity.logged", {
        entityType: "issue",
        entityId: "chat-1",
        action: "issue.conversation_session_started",
      }),
      () => null,
      gate,
      ACTOR,
    );
    expect(handoffAborted).toBe(true);
    resolveOldHandoffs({ pages: [{ items: [{ id: "stale-old-session" }], nextCursor: null }], pageParams: [null] });
    await vi.advanceTimersByTimeAsync(0);
    expect(handoffsRead).toHaveBeenCalledTimes(2);

    unsubFeed();
    unsubHistory();
    unsubHandoffs();
  });

  it("refreshes an idle attention feed immediately on approval.approved even while a slow attention/history read is in flight", async () => {
    const feedKey = [...queryKeys.attention(COMPANY), "viewer", "mine", "coordinator", "pending"] as const;
    const historyKey = [...queryKeys.attention(COMPANY), "history", "recent", "mine"] as const;

    let resolveSlowHistory!: (value: { items: unknown[] }) => void;
    const feedRead = vi.fn(async () => ({ items: feedRead.mock.calls.length === 1 ? [{ id: "approval-1" }] : [] }));
    const historyRead = vi.fn(() => {
      if (historyRead.mock.calls.length === 1) {
        return new Promise<{ items: unknown[] }>((resolve) => {
          resolveSlowHistory = resolve;
        });
      }
      return Promise.resolve({ items: [{ id: "approval-1-resolved" }] });
    });

    const unsubFeed = new QueryObserver(client, { queryKey: feedKey, queryFn: feedRead, staleTime: Infinity }).subscribe(() => {});
    const unsubHistory = new QueryObserver(client, { queryKey: historyKey, queryFn: historyRead, staleTime: Infinity }).subscribe(() => {});

    // Feed settles immediately; history remains slow/in-flight.
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(1);
    expect(historyRead).toHaveBeenCalledTimes(1);

    const gate = makeGate();
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("activity.logged", {
        entityType: "approval",
        entityId: "approval-1",
        action: "approval.approved",
        actorType: "user",
        actorId: "viewer",
      }),
      () => null,
      gate,
      ACTOR,
    );

    // Idle feed refreshes IMMEDIATELY without waiting for slow history!
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(feedKey)).toEqual({ items: [] });
    expect(historyRead).toHaveBeenCalledTimes(1);

    // A narrower immediate event (approval.created, includeHistory: false) arriving
    // before slow history settles must NOT drop the queued history follow-up.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      COMPANY,
      "/DEMO/decisions",
      makeLiveEvent("activity.logged", {
        entityType: "approval",
        entityId: "approval-2",
        action: "approval.created",
        actorType: "agent",
        actorId: "agent-1",
      }),
      () => null,
      gate,
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(3);
    expect(historyRead).toHaveBeenCalledTimes(1);

    // Once slow history finishes, history STILL follows up with a fresh read!
    resolveSlowHistory({ items: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(feedRead).toHaveBeenCalledTimes(3);
    expect(historyRead).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(historyKey)).toEqual({ items: [{ id: "approval-1-resolved" }] });

    unsubFeed();
    unsubHistory();
  });
});
