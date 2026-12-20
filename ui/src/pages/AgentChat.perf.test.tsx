// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver, focusManager } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, CompactIssue, Issue } from "@paperclipai/shared";
import { AgentChatReadProvider, useAgentChatRead } from "@/hooks/useAgentChatRead";
import { useOpenAgentChat } from "@/hooks/useAgentChatNavigation";
import { AgentChatPin, agentChatPinKey } from "@/components/AgentChatPin";
import { AgentConversationsSidebar } from "@/components/AgentConversationsSidebar";
import { AgentTasksPanel, filterCompactAgentTasks } from "@/components/chat/AgentWorkPanels";
import {
  adoptHardLoadChatBootstrap,
  CHAT_BOOTSTRAP_PRELOAD_LIMIT,
  CHAT_BOOTSTRAP_SHARE_DEADLINE_MS,
  readFromIssueChatBootstrap,
  resetIssueChatBootstrapsForTest,
  type EarlyAgentChatBootstrapPayload,
} from "@/lib/issue-chat-bootstrap";
import { EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL } from "@/lib/issue-detail-preload-events";
import { markAgentChatPainted, resetAgentChatPaintedForTest } from "@/hooks/useChatInitialLoadSettled";
import { defaultIssueFilterState } from "@/lib/issue-filters";
import { queryKeys } from "@/lib/queryKeys";
import { __liveUpdatesTestUtils } from "@/context/LiveUpdatesProvider";
import { AgentChat } from "./AgentChat";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const USER_ID = "user-1";
const CHAT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MSG_1 = "11111111-1111-4111-8111-111111111111";
const MSG_2 = "22222222-2222-4222-8222-222222222222";
const MSG_3 = "33333333-3333-4333-8333-333333333333";

const EMPTY_PINS: string[] = [];
const EMPTY_PIN_SET = new Set<string>();
const mocks = vi.hoisted(() => ({
  markRead: vi.fn(),
  list: vi.fn(),
  listCompact: vi.fn(),
  ensureChat: vi.fn(),
  getChat: vi.fn(),
  listChats: vi.fn(),
  listAgents: vi.fn(),
  getAgent: vi.fn(),
  getSession: vi.fn(),
  chatBootstrap: vi.fn(),
  pins: [] as string[],
  pinKeys: new Set<string>(),
}));

vi.mock("@/api/issues", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/issues")>();
  return {
    ...actual,
    issuesApi: {
      ...actual.issuesApi,
      markRead: mocks.markRead,
      list: mocks.list,
      listCompact: mocks.listCompact,
      chatBootstrap: mocks.chatBootstrap,
    },
  };
});

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: mocks.listAgents,
    get: mocks.getAgent,
  },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: mocks.getSession,
  },
}));

vi.mock("@/hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("./IssueDetail", () => ({
  TaskDetailSurface: ({
    conversation,
  }: {
    conversation?: { issue: Issue | null; userId?: string | null; ensureIssue?: () => Promise<Issue> };
  }) => (
    <>
      <div data-testid="chat-surface" data-user-id={conversation?.userId ?? ""}>
        {conversation?.issue?.id ?? "draft"}
      </div>
      <button type="button" data-testid="ensure-chat" onClick={() => void conversation?.ensureIssue?.()}>
        Ensure
      </button>
    </>
  ),
}));

vi.mock("@/api/agentChats", () => ({
  agentChatsApi: {
    ensure: mocks.ensureChat,
    get: mocks.getChat,
    list: mocks.listChats,
    greet: vi.fn(),
    startOnboarding: vi.fn(),
  },
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
  }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" },
    companies: [{ id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" }],
  }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({
    openNewAgent: vi.fn(),
  }),
}));

vi.mock("@/hooks/usePinnedNavigation", () => ({
  usePinnedNavigation: () => ({
    pins: mocks.pins.length > 0 ? mocks.pins : EMPTY_PINS,
    keys: mocks.pinKeys.size > 0 ? mocks.pinKeys : EMPTY_PIN_SET,
    canPin: true,
    error: null,
    toggle: vi.fn(),
    reorder: vi.fn(),
  }),
}));

const AGENT: Agent = {
  id: "agent-1",
  companyId: COMPANY_ID,
  name: "Mayer",
  urlKey: "mayer",
  role: "ceo",
  title: "Chief of Staff",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "claude_local",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

function ChatBubble({ id, createdAt }: { id: string; createdAt: string }) {
  const ref = useAgentChatRead(id, createdAt, true);
  return <div ref={ref}>{id}</div>;
}

describe("/chats duplicate read elimination, instant thread switch, and compact mention/task queries", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let rafQueue: FrameRequestCallback[];

  beforeEach(() => {
    resetIssueChatBootstrapsForTest();
    rafQueue = [];
    const cancelledRafIds = new Set<number>();
    let nextRafId = 0;
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      const id = ++nextRafId;
      rafQueue.push((ts) => {
        if (!cancelledRafIds.has(id)) cb(ts);
      });
      return id;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn((id: number) => {
      cancelledRafIds.add(id);
    }));
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: 0, bottom: 100, height: 100, left: 0, right: 100, width: 100, x: 0, y: 0, toJSON() {},
    });

    mocks.markRead.mockReset().mockResolvedValue({ id: CHAT_ID, lastReadAt: new Date("2026-10-30T12:05:00.000Z") });
    mocks.list.mockReset().mockResolvedValue([]);
    mocks.listCompact.mockReset().mockResolvedValue([]);
    mocks.ensureChat.mockReset().mockResolvedValue({ id: CHAT_ID } as Issue);
    mocks.getChat.mockReset().mockResolvedValue(null);
    mocks.listChats.mockReset().mockResolvedValue([]);
    mocks.listAgents.mockReset().mockResolvedValue([AGENT]);
    mocks.getAgent.mockReset().mockResolvedValue(AGENT);
    mocks.getSession.mockReset().mockResolvedValue({
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    mocks.chatBootstrap.mockReset().mockResolvedValue({ items: [] });

    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    resetAgentChatPaintedForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    resetAgentChatPaintedForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function flushAnimationFrameWithPerCallbackMicrotasks() {
    while (rafQueue.length > 0) {
      const callbacks = [...rafQueue];
      rafQueue.length = 0;
      for (const cb of callbacks) {
        await act(async () => {
          cb(16);
          await Promise.resolve();
        });
      }
    }
  }

  it("sends 0 POST /issues/:id/read requests when opening an already-read chat", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentChatReadProvider
            issueId={CHAT_ID}
            companyId={COMPANY_ID}
            userId={USER_ID}
            isUnreadForMe={false}
            initialLastReadAt="2026-10-30T12:05:00.000Z"
          >
            <div className="task-chat-scroll-viewport">
              <ChatBubble id={MSG_1} createdAt="2026-10-30T12:01:00.000Z" />
              <ChatBubble id={MSG_2} createdAt="2026-10-30T12:05:00.000Z" />
            </div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );
    });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).not.toHaveBeenCalled();
  });

  it("coalesces multiple visible unread messages in the initial rAF turn into 1 POST /read and patches agentChats caches in-place with 0 refetches", async () => {
    const chatIssue = {
      id: CHAT_ID,
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
      isUnreadForMe: true,
      unreadMessageCount: 3,
      lastExternalCommentAt: new Date("2026-10-30T12:03:00.000Z"),
    } as Issue;
    const listKey = queryKeys.agentChats.list(COMPANY_ID, USER_ID);
    const detailKey = queryKeys.agentChats.detail(COMPANY_ID, USER_ID, AGENT.id);
    client.setQueryData(listKey, [chatIssue]);
    client.setQueryData(detailKey, chatIssue);

    const listQueryFn = vi.fn(async () => [chatIssue]);
    const detailQueryFn = vi.fn(async () => chatIssue);
    const listObs = new QueryObserver(client, { queryKey: listKey, queryFn: listQueryFn, staleTime: 30_000 });
    const detailObs = new QueryObserver(client, { queryKey: detailKey, queryFn: detailQueryFn, staleTime: 30_000 });
    const unsubList = listObs.subscribe(() => {});
    const unsubDetail = detailObs.subscribe(() => {});
    listQueryFn.mockClear();
    detailQueryFn.mockClear();

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentChatReadProvider
            issueId={CHAT_ID}
            companyId={COMPANY_ID}
            userId={USER_ID}
            isUnreadForMe={true}
          >
            <div className="task-chat-scroll-viewport">
              <ChatBubble id={MSG_1} createdAt="2026-10-30T12:01:00.000Z" />
              <ChatBubble id={MSG_2} createdAt="2026-10-30T12:02:00.000Z" />
              <ChatBubble id={MSG_3} createdAt="2026-10-30T12:03:00.000Z" />
            </div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );
    });

    await flushAnimationFrameWithPerCallbackMicrotasks();

    expect(mocks.markRead).toHaveBeenCalledTimes(1);
    expect(mocks.markRead).toHaveBeenCalledWith(CHAT_ID, MSG_3);
    expect(listQueryFn).not.toHaveBeenCalled();
    expect(detailQueryFn).not.toHaveBeenCalled();
    expect(client.getQueryData<Issue[]>(listKey)?.[0]).toMatchObject({
      isUnreadForMe: false,
      unreadMessageCount: 0,
    });
    expect(client.getQueryData<Issue>(detailKey)).toMatchObject({
      isUnreadForMe: false,
      unreadMessageCount: 0,
    });

    // Live echo of issue.read_marked for a known agent chat also updates in-place with 0 refetches
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      COMPANY_ID,
      {
        entityType: "issue",
        entityId: CHAT_ID,
        action: "issue.read_marked",
        actorType: "user",
        actorId: USER_ID,
        details: { userId: USER_ID },
      },
      { userId: USER_ID, agentId: null },
    );
    expect(listQueryFn).not.toHaveBeenCalled();
    expect(detailQueryFn).not.toHaveBeenCalled();

    unsubList();
    unsubDetail();
  });

  it("navigates immediately in useOpenAgentChat without blocking on agentChatsApi.ensure", async () => {
    let openFn!: (agent: Agent) => Promise<void>;
    function Probe() {
      openFn = useOpenAgentChat(COMPANY_ID, USER_ID);
      const loc = useLocation();
      return <output data-testid="loc">{loc.pathname}</output>;
    }
    mocks.ensureChat.mockImplementation(() => new Promise(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats"]}>
            <Routes>
              <Route path="/:companyPrefix/*" element={<Probe />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await openFn(AGENT);
    });

    expect(mocks.ensureChat).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="loc"]')?.textContent).toBe("/ACME/chats/mayer");
  });

  it("uses issuesApi.listCompact with projection: 'index' in AgentTasksPanel", async () => {
    client.setQueryData(queryKeys.projects.list(COMPANY_ID), []);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <AgentTasksPanel companyId={COMPANY_ID} agentId={AGENT.id} excludeIssueId={CHAT_ID} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.listCompact).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({
        participantAgentId: AGENT.id,
        projection: "index",
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("reuses in-flight byRef GET /chats/:agentRef when agent + session settle mid-flight and skips GET /chats/:agentId when agentChats.list initialData is fresh", async () => {
    const chatIssue = {
      id: CHAT_ID,
      identifier: "ACME-99",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
    } as Issue;

    let resolveGetChat!: (value: Issue | null) => void;
    mocks.getChat.mockImplementation(
      () => new Promise<Issue | null>((resolve) => { resolveGetChat = resolve; }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    // Allow agents + session to settle while byRef GET /chats/mayer is still in flight
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      resolveGetChat(chatIssue);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(mocks.getChat).toHaveBeenCalledTimes(1);
    expect(mocks.getChat).toHaveBeenCalledWith(COMPANY_ID, "mayer");
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(CHAT_ID);

    // Warm switch to another agent already present in fresh agentChats.list makes 0 GET /chats/:id calls
    const secondAgent: Agent = { ...AGENT, id: "agent-2", name: "Builder", urlKey: "builder" };
    const secondIssue = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      identifier: "ACME-100",
      companyId: COMPANY_ID,
      conversationAgentId: secondAgent.id,
      conversationUserId: USER_ID,
    } as Issue;
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT, secondAgent]);
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), [chatIssue, secondIssue]);
    mocks.getChat.mockClear();

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter key="builder" initialEntries={["/ACME/chats/builder"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(mocks.getChat).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(secondIssue.id);
  });

  it("preserves unread state and refreshes agentChats.list when a newer reply arrives while markRead is in flight, and patches myLastTouchAt on cross-tab read_marked", async () => {
    let resolveMarkRead!: (receipt: { id: string; lastReadAt: Date }) => void;
    mocks.markRead.mockImplementation(
      () => new Promise((resolve) => { resolveMarkRead = resolve; }),
    );

    const chatIssue = {
      id: CHAT_ID,
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
      isUnreadForMe: true,
      unreadMessageCount: 1,
      myLastTouchAt: new Date("2026-10-30T12:00:00.000Z"),
      lastExternalCommentAt: new Date("2026-10-30T12:01:00.000Z"),
    } as Issue;
    const listKey = queryKeys.agentChats.list(COMPANY_ID, USER_ID);
    client.setQueryData(listKey, [chatIssue]);
    const listQueryFn = vi.fn(async () => [
      {
        ...chatIssue,
        isUnreadForMe: true,
        unreadMessageCount: 1,
        lastExternalCommentAt: new Date("2026-10-30T12:04:00.000Z"),
      },
    ]);
    const listObs = new QueryObserver(client, { queryKey: listKey, queryFn: listQueryFn, staleTime: 30_000 });
    const unsubList = listObs.subscribe(() => {});
    listQueryFn.mockClear();

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentChatReadProvider issueId={CHAT_ID} companyId={COMPANY_ID} userId={USER_ID} isUnreadForMe={true}>
            <div className="task-chat-scroll-viewport">
              <ChatBubble id={MSG_1} createdAt="2026-10-30T12:01:00.000Z" />
            </div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );
    });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).toHaveBeenCalledWith(CHAT_ID, MSG_1);

    // Newer external reply arrives in cache before markRead resolves
    client.setQueryData<Issue[]>(listKey, [
      {
        ...chatIssue,
        isUnreadForMe: true,
        unreadMessageCount: 2,
        lastExternalCommentAt: new Date("2026-10-30T12:04:00.000Z"),
      },
    ]);

    await act(async () => {
      resolveMarkRead({ id: CHAT_ID, lastReadAt: new Date("2026-10-30T12:01:00.000Z") });
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });

    // Must NOT wipe isUnreadForMe to false; triggers list refresh to recompute count
    expect(client.getQueryData<Issue[]>(listKey)?.[0]?.isUnreadForMe).toBe(true);
    expect(listQueryFn).toHaveBeenCalledTimes(1);

    // Cross-tab issue.read_marked covering the newer reply updates myLastTouchAt & clears unread in-place
    listQueryFn.mockClear();
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      COMPANY_ID,
      {
        entityType: "issue",
        entityId: CHAT_ID,
        action: "issue.read_marked",
        actorType: "user",
        actorId: USER_ID,
        details: { userId: USER_ID, lastReadAt: "2026-10-30T12:05:00.000Z" },
      },
      { userId: USER_ID, agentId: null },
    );
    expect(listQueryFn).not.toHaveBeenCalled();
    const patched = client.getQueryData<Issue[]>(listKey)?.[0];
    expect(patched?.isUnreadForMe).toBe(false);
    expect(patched?.unreadMessageCount).toBe(0);
    expect(new Date(patched!.myLastTouchAt!).toISOString()).toBe("2026-10-30T12:05:00.000Z");

    unsubList();
  });

  it("filters compact agent tasks consistently across assignees, displayStatus, liveOnly, projects, and canonical issueUpdatedTime", () => {
    const now = new Date("2026-10-31T12:00:00.000Z");
    const makeCompactTask = (overrides: Partial<CompactIssue>): CompactIssue =>
      ({
        listProjection: "index",
        id: "task-1",
        companyId: COMPANY_ID,
        projectId: "proj-1",
        projectWorkspaceId: null,
        goalId: null,
        parentId: null,
        visibility: undefined,
        privacyRootIssueId: null,
        title: "Task 1",
        description: null,
        status: "in_progress",
        displayStatus: undefined,
        scope: "company",
        workMode: "task",
        priority: "medium",
        reviewPolicy: "none",
        assigneeAgentId: AGENT.id,
        assigneeUserId: null,
        checkoutRunId: null,
        executionRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        createdByAgentId: null,
        createdByUserId: USER_ID,
        issueNumber: 1,
        identifier: "ACME-1",
        originKind: "manual",
        originId: null,
        originRunId: null,
        requestDepth: 0,
        billingCode: null,
        executionWorkspaceId: null,
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
        createdAt: new Date("2026-10-20T00:00:00.000Z"),
        updatedAt: new Date("2026-10-20T00:00:00.000Z"),
        lastActivityAt: null,
        lastExternalCommentAt: null,
        externalConversationState: null,
        ...overrides,
      }) as CompactIssue;

    const activeAssigned = makeCompactTask({
      id: "active-assigned",
      executionRunId: "run-1",
      lastExternalCommentAt: new Date("2026-10-31T08:00:00.000Z"),
    });
    const unassignedDone = makeCompactTask({
      id: "unassigned-done",
      assigneeAgentId: null,
      assigneeUserId: null,
      status: "in_progress",
      displayStatus: "done",
      projectId: "proj-2",
      updatedAt: new Date("2026-10-25T00:00:00.000Z"),
    });

    const tasks = [activeAssigned, unassignedDone];

    expect(
      filterCompactAgentTasks(tasks, { ...defaultIssueFilterState, assignees: ["__unassigned"] }, now).map((t) => t.id),
    ).toEqual(["unassigned-done"]);

    expect(
      filterCompactAgentTasks(tasks, { ...defaultIssueFilterState, statuses: ["done"] }, now).map((t) => t.id),
    ).toEqual(["unassigned-done"]);

    expect(
      filterCompactAgentTasks(tasks, { ...defaultIssueFilterState, liveOnly: true }, now).map((t) => t.id),
    ).toEqual(["active-assigned"]);

    expect(
      filterCompactAgentTasks(tasks, { ...defaultIssueFilterState, projects: ["proj-2"] }, now).map((t) => t.id),
    ).toEqual(["unassigned-done"]);

    // updatedAt is 11 days old, but lastExternalCommentAt is 4h ago -> included in 24h window via issueUpdatedTime
    expect(
      filterCompactAgentTasks(tasks, { ...defaultIssueFilterState, updatedWithin: "24h" }, now).map((t) => t.id),
    ).toEqual(["active-assigned"]);
  });

  it("filters 200 compact agent tasks with all supported filters enabled within a strict linear work budget", () => {
    const now = new Date("2026-10-31T12:00:00.000Z");
    const TASK_COUNT = 200;
    // At most 12 tracked field reads per task across 200 tasks (2,400 max). A nested scan across 60 filter selections would exceed 10,000.
    const MAX_WORK_UNITS = TASK_COUNT * 12;
    let workUnits = 0;
    const countWork = () => {
      workUnits += 1;
      if (workUnits > MAX_WORK_UNITS) {
        throw new Error(`filterCompactAgentTasks work exceeded linear budget (${workUnits} > ${MAX_WORK_UNITS})`);
      }
    };

    const tasks: CompactIssue[] = Array.from({ length: TASK_COUNT }, (_, i) => {
      const isMatch = i % 25 === 0;
      const base = {
        listProjection: "index",
        id: `task-${i}`,
        companyId: COMPANY_ID,
        projectId: isMatch ? `proj-${i % 50}` : `other-proj-${i}`,
        projectWorkspaceId: null,
        goalId: null,
        parentId: null,
        visibility: undefined,
        privacyRootIssueId: null,
        title: `Task ${i}`,
        description: null,
        status: "in_progress",
        displayStatus: isMatch ? "in_progress" : i % 3 === 0 ? "done" : undefined,
        scope: "company",
        workMode: "task",
        priority: isMatch ? "high" : "low",
        reviewPolicy: "none",
        assigneeAgentId: isMatch ? `agent-${i % 50}` : i % 7 === 0 ? null : `unmatched-agent-${i}`,
        assigneeUserId: null,
        checkoutRunId: null,
        executionRunId: isMatch || i % 2 === 0 ? `run-${i}` : null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        createdByAgentId: isMatch ? `creator-agent-${i % 50}` : null,
        createdByUserId: isMatch ? null : `other-user-${i}`,
        issueNumber: i + 1,
        identifier: `ACME-${i + 1}`,
        originKind: isMatch || i % 4 === 0 ? "routine_execution" : "manual",
        originId: null,
        originRunId: null,
        requestDepth: 0,
        billingCode: null,
        executionWorkspaceId: null,
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
        createdAt: new Date("2026-10-20T00:00:00.000Z"),
        updatedAt: new Date("2026-10-20T00:00:00.000Z"),
        lastActivityAt: null,
        lastExternalCommentAt: new Date("2026-10-31T09:00:00.000Z"),
        externalConversationState: null,
      } as unknown as CompactIssue;

      return new Proxy(base, {
        get(target, prop, receiver) {
          if (typeof prop === "string") countWork();
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const filterValues = (prefix: string) =>
      Array.from({ length: 60 }, (_, idx) => {
        const value = `${prefix}-${idx}`;
        return {
          toString: () => {
            countWork();
            return value;
          },
          valueOf: () => value,
        };
      }).map((entry) => String(entry));
    // Reset after building fixture strings so we measure filterCompactAgentTasks work exclusively.
    const assignees = ["__unassigned", ...filterValues("agent")];
    const creators = [
      ...Array.from({ length: 30 }, (_, idx) => `agent:creator-agent-${idx}`),
      ...Array.from({ length: 30 }, (_, idx) => `user:creator-user-${idx}`),
    ];
    const projects = Array.from({ length: 60 }, (_, idx) => `proj-${idx}`);
    workUnits = 0;

    const matched = filterCompactAgentTasks(
      tasks,
      {
        ...defaultIssueFilterState,
        updatedWithin: "24h",
        liveOnly: true,
        routineTasksOnly: true,
        statuses: ["in_progress", "todo"],
        priorities: ["high", "critical"],
        assignees,
        creators,
        projects,
      },
      now,
    );

    // Indices 0, 25, 100, 125 have creator-agent-(i % 50) < 30 (0, 25, 0, 25); 50->0, 75->25, 150->0, 175->25 also < 30 -> all 8 match!
    expect(matched.map((t) => t.id)).toEqual([
      "task-0",
      "task-25",
      "task-50",
      "task-75",
      "task-100",
      "task-125",
      "task-150",
      "task-175",
    ]);
    expect(workUnits).toBeGreaterThan(0);
    expect(workUnits).toBeLessThanOrEqual(MAX_WORK_UNITS);
  });

  it("skips read receipts for messages covered by initialLastReadAt across concealed frames while still marking uncovered new replies read before isUnreadForMe refreshes", async () => {
    let atBottom = false;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => (atBottom ? 100 : 300));
    const renderChat = (bubbles: ReactNode, initialLastReadAt: string | null = "2026-10-30T12:01:00.000Z", id = CHAT_ID, unread = false) =>
      root.render(
        <QueryClientProvider client={client}>
          <AgentChatReadProvider issueId={id} companyId={COMPANY_ID} userId={USER_ID} isUnreadForMe={unread} initialLastReadAt={initialLastReadAt}>
            <div className="task-chat-scroll-viewport">{bubbles}</div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );

    await act(async () => { renderChat(<><ChatBubble id={MSG_1} createdAt="2026-10-30T12:00:00.000Z" /><ChatBubble id={MSG_2} createdAt="2026-10-30T12:01:00.000Z" /></>); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).not.toHaveBeenCalled();

    // Before the thread settles at bottom or chat-details flips isUnreadForMe to true, a newer reply arrives and reveals at bottom
    atBottom = true;
    await act(async () => {
      renderChat(<><ChatBubble id={MSG_1} createdAt="2026-10-30T12:00:00.000Z" /><ChatBubble id={MSG_2} createdAt="2026-10-30T12:01:00.000Z" /><ChatBubble id={MSG_3} createdAt="2026-10-30T12:02:00.000Z" /></>);
    });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).toHaveBeenCalledTimes(1);
    expect(mocks.markRead).toHaveBeenCalledWith(CHAT_ID, MSG_3);

    // Initially empty chat (initialLastReadAt=null, isUnreadForMe=false) marks its first post-mount reply read even when server clock is behind browser clock
    mocks.markRead.mockClear();
    const emptyChatId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const skewedPastServerIso = new Date(Date.now() - 300_000).toISOString();
    await act(async () => { renderChat(null, null, emptyChatId); });
    await act(async () => { renderChat(<ChatBubble id={MSG_1} createdAt={skewedPastServerIso} />, null, emptyChatId); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).toHaveBeenCalledTimes(1);
    expect(mocks.markRead).toHaveBeenCalledWith(emptyChatId, MSG_1);
  });

  it("marks a short unread conversation read as soon as its [inert] reveal wrapper becomes visible without requiring a scroll event", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentChatReadProvider issueId={CHAT_ID} companyId={COMPANY_ID} userId={USER_ID} isUnreadForMe={true}>
            <div data-testid="concealed-shell" inert><div className="task-chat-scroll-viewport"><ChatBubble id={MSG_1} createdAt="2026-10-30T12:01:00.000Z" /></div></div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );
    });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).not.toHaveBeenCalled();

    const shell = container.querySelector('[data-testid="concealed-shell"]')!;
    await act(async () => { shell.removeAttribute("inert"); await Promise.resolve(); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).toHaveBeenCalledTimes(1);
    expect(mocks.markRead).toHaveBeenCalledWith(CHAT_ID, MSG_1);
  });

  it("coalesces staggered observer/scroll callbacks across microtasks within the same animation frame into 1 POST /issues/:id/read", async () => {
    let secondVisible = false;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.textContent === MSG_2 && !secondVisible) {
        return { top: 200, bottom: 250, height: 50, left: 0, right: 100, width: 100, x: 0, y: 200, toJSON() {} };
      }
      return { top: 0, bottom: 100, height: 100, left: 0, right: 100, width: 100, x: 0, y: 0, toJSON() {} };
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentChatReadProvider issueId={CHAT_ID} companyId={COMPANY_ID} userId={USER_ID} isUnreadForMe={true}>
            <div className="task-chat-scroll-viewport">
              <ChatBubble id={MSG_1} createdAt="2026-10-30T12:01:00.000Z" />
              <ChatBubble id={MSG_2} createdAt="2026-10-30T12:02:00.000Z" />
            </div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );
    });
    const viewport = container.querySelector(".task-chat-scroll-viewport")!;
    await act(async () => { viewport.dispatchEvent(new Event("scroll")); await Promise.resolve(); });
    secondVisible = true;
    await act(async () => { viewport.dispatchEvent(new Event("scroll")); await Promise.resolve(); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).toHaveBeenCalledTimes(1);
    expect(mocks.markRead).toHaveBeenCalledWith(CHAT_ID, MSG_2);
  });

  it("preloads top visible existing conversations in AgentConversationsSidebar and warms on 120ms hover dwell or pointerdown while ignoring brief hover sweeps", async () => {
    void AgentChatPin;
    vi.useFakeTimers();
    const secondAgent: Agent = { ...AGENT, id: "agent-2", name: "Builder", urlKey: "builder" };
    const thirdAgent: Agent = { ...AGENT, id: "agent-3", name: "Reviewer", urlKey: "reviewer" };
    const zoeAgent: Agent = { ...AGENT, id: "agent-4", name: "Zoe", urlKey: "zoe" };
    const emileAgent: Agent = { ...AGENT, id: "agent-5", name: "Émile", urlKey: "emile" };
    const mkChat = (id: string, identifier: string, agentId: string, min: number) =>
      ({ id, identifier, companyId: COMPANY_ID, conversationAgentId: agentId, conversationUserId: USER_ID, updatedAt: new Date(`2026-10-30T12:0${min}:00.000Z`) }) as Issue;
    const firstChat = mkChat(CHAT_ID, "ACME-1", AGENT.id, 5);
    const secondChat = mkChat("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "ACME-2", secondAgent.id, 4);
    const thirdChat = mkChat("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "ACME-3", thirdAgent.id, 3);
    const roster = [AGENT, secondAgent, thirdAgent, zoeAgent, emileAgent];
    let resolveBatch!: (value: unknown) => void;
    mocks.chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { resolveBatch = resolve; }));

    client.setQueryData(queryKeys.auth.session, { session: { id: "s1", userId: USER_ID }, user: { id: USER_ID, email: "user@example.test", name: "User", image: null }, sentryDsn: null });
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), roster);
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), [firstChat, secondChat, thirdChat]);
    client.setQueryData(queryKeys.resourceMemberships.mine(COMPANY_ID), { projectMemberships: {}, agentMemberships: {}, starredProjectIds: [], starredAgentIds: [], starredDocumentIds: [], projectStarredAt: {}, agentStarredAt: {}, documentStarredAt: {}, updatedAt: null });
    mocks.listAgents.mockResolvedValue(roster);
    mocks.listChats.mockResolvedValue([firstChat, secondChat, thirdChat]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes><Route path="/:companyPrefix/chats/:agentRef" element={<AgentConversationsSidebar />} /></Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    const navLinks = [...container.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Agent conversations"] a[href*="/chats/"]')].map((el) => el.getAttribute("aria-label"));
    expect(navLinks.indexOf("Open chat with Émile")).toBeGreaterThan(-1);
    expect(navLinks.indexOf("Open chat with Émile")).toBeLessThan(navLinks.indexOf("Open chat with Zoe"));
    await flushAnimationFrameWithPerCallbackMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    // Background conversation preload stays deferred until conversation paint + post-settle defer window.
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();
    await act(async () => { markAgentChatPainted(); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenCalledWith(COMPANY_ID, expect.arrayContaining([firstChat.id, secondChat.id, thirdChat.id]));

    // Hovering Builder while the 10-task background batch is still in flight joins the batch without starting a duplicate request
    const builderLink = container.querySelector<HTMLAnchorElement>('a[aria-label="Open chat with Builder"]')!;
    const reviewerLink = container.querySelector<HTMLAnchorElement>('a[aria-label="Open chat with Reviewer"]')!;
    act(() => { builderLink.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(130); });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    act(() => { builderLink.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); });
    await act(async () => { resolveBatch({ items: [] }); await Promise.resolve(); });

    resetIssueChatBootstrapsForTest();
    mocks.chatBootstrap.mockClear();

    act(() => { builderLink.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    act(() => { builderLink.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();

    act(() => { builderLink.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(130); });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenCalledWith(COMPANY_ID, [secondChat.id]);

    mocks.chatBootstrap.mockClear();
    act(() => { reviewerLink.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenCalledWith(COMPANY_ID, [thirdChat.id]);
  });

  it("keeps AgentConversationsSidebar linear across hundreds of agents and chats, prioritizes pinned preloads, and avoids collection work on unchanged rerenders", async () => {
    vi.useFakeTimers();
    const { createIssue, storybookAgents } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
      "../../storybook/fixtures/paperclipData",
    );
    const AGENT_COUNT = 400;
    const CHAT_COUNT = 300;
    let chatReads = 0;
    let agentReads = 0;
    let chatLimit = CHAT_COUNT * 32;
    let agentLimit = AGENT_COUNT * 64;

    const agents: Agent[] = Array.from({ length: AGENT_COUNT }, (_, idx) => {
      const seed = storybookAgents[idx % storybookAgents.length]!;
      const base: Agent = { ...seed, id: `agent-${idx}`, companyId: COMPANY_ID, status: "idle", name: `Agent ${String(AGENT_COUNT - idx).padStart(4, "0")}`, urlKey: `agent-${idx}` };
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && ++agentReads > agentLimit) throw new Error(`Sidebar agent reads exceeded linear budget (${agentReads} > ${agentLimit})`);
          return Reflect.get(target, prop, receiver);
        },
      });
    });
    const chats: Issue[] = Array.from({ length: CHAT_COUNT }, (_, idx) => {
      const base = createIssue({
        id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`, identifier: `ACME-${idx + 1}`, companyId: COMPANY_ID,
        conversationAgentId: `agent-${idx}`, conversationUserId: USER_ID, isUnreadForMe: idx % 15 === 0,
        unreadMessageCount: idx % 15 === 0 ? 2 : 0, conversationState: idx % 20 === 0 ? "active" : "idle",
      } as Partial<Issue>);
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && ++chatReads > chatLimit) throw new Error(`Sidebar chat reads exceeded linear budget (${chatReads} > ${chatLimit})`);
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const pinnedEntries = [agentChatPinKey(COMPANY_ID, "agent-250"), agentChatPinKey(COMPANY_ID, "agent-180")];
    mocks.pins = pinnedEntries;
    mocks.pinKeys = new Set(pinnedEntries);
    client.setQueryData(queryKeys.auth.session, { session: { id: "s1", userId: USER_ID }, user: { id: USER_ID, email: "user@example.test", name: "User", image: null }, sentryDsn: null });
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), agents);
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), chats);
    client.setQueryData(queryKeys.resourceMemberships.mine(COMPANY_ID), { projectMemberships: {}, agentMemberships: {}, starredProjectIds: [], starredAgentIds: [], starredDocumentIds: [], projectStarredAt: {}, agentStarredAt: {}, documentStarredAt: {}, updatedAt: null });
    mocks.listAgents.mockResolvedValue(agents);
    mocks.listChats.mockResolvedValue(chats);
    chatReads = 0;
    agentReads = 0;

    const renderSidebar = (tick = 0) =>
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/agent-0"]}>
            <div data-tick={tick}>
              <Routes><Route path="/:companyPrefix/chats/:agentRef" element={<AgentConversationsSidebar />} /></Routes>
            </div>
          </MemoryRouter>
        </QueryClientProvider>,
      );

    await act(async () => { renderSidebar(0); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();
    await act(async () => { markAgentChatPainted(); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await flushAnimationFrameWithPerCallbackMicrotasks();

    const expectedIds = [
      `00000000-0000-4000-8000-${String(251).padStart(12, "0")}`,
      `00000000-0000-4000-8000-${String(181).padStart(12, "0")}`,
      ...Array.from({ length: CHAT_BOOTSTRAP_PRELOAD_LIMIT - 2 }, (_, idx) => `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`),
    ];
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenCalledWith(COMPANY_ID, expectedIds);

    const firstChatReads = chatReads;
    const firstAgentReads = agentReads;
    chatLimit = firstChatReads;
    agentLimit = firstAgentReads + 5 * AGENT_COUNT * 40;
    for (let tick = 1; tick <= 5; tick += 1) {
      await act(async () => { renderSidebar(tick); });
    }
    expect(chatReads).toBe(firstChatReads);
    expect(agentReads - firstAgentReads).toBeLessThanOrEqual(5 * AGENT_COUNT * 40);
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    mocks.pins = [];
    mocks.pinKeys = new Set();
  });

  it("reuses resolved byRef GET /chats/:agentRef when it settles before agents + session and preserves detail invalidation parity", async () => {
    const chatIssue = {
      id: CHAT_ID,
      identifier: "ACME-99",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
    } as Issue;

    let resolveAgents!: (value: Agent[]) => void;
    mocks.listAgents.mockImplementation(
      () => new Promise<Agent[]>((resolve) => { resolveAgents = resolve; }),
    );
    mocks.getChat.mockResolvedValue(chatIssue);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Let speculative byRef resolve while agents list is still pending
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(mocks.getChat).toHaveBeenCalledTimes(1);

    // Now settle agents list so chat query enables
    await act(async () => {
      resolveAgents([AGENT]);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(mocks.getChat).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(CHAT_ID);

    // Explicit invalidation of the canonical detail key must still refetch fresh data
    const updatedChat = { ...chatIssue, title: "Updated" } as Issue;
    mocks.getChat.mockResolvedValueOnce(updatedChat);
    await act(async () => {
      await client.invalidateQueries({
        queryKey: queryKeys.agentChats.detail(COMPANY_ID, USER_ID, AGENT.id),
      });
    });
    expect(mocks.getChat).toHaveBeenCalledTimes(2);
    expect(mocks.getChat).toHaveBeenLastCalledWith(COMPANY_ID, AGENT.id);
  });

  it("reuses a resolved null byRef draft response when it settles before agents + session", async () => {
    let resolveAgents!: (value: Agent[]) => void;
    mocks.listAgents.mockImplementation(
      () => new Promise<Agent[]>((resolve) => { resolveAgents = resolve; }),
    );
    mocks.getChat.mockResolvedValue(null);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(mocks.getChat).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAgents([AGENT]);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(mocks.getChat).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe("draft");
  });

  it("refetches fresh chat detail on remount after detail invalidation instead of reusing stale byRef cache", async () => {
    const staleChat = {
      id: CHAT_ID,
      identifier: "ACME-99",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
      title: "Before update",
    } as Issue;
    const freshChat = {
      ...staleChat,
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      title: "After live update",
    } as Issue;

    mocks.getChat.mockResolvedValueOnce(staleChat);

    const renderAgentChat = () =>
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );

    await act(async () => { renderAgentChat(); });
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(mocks.getChat).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(CHAT_ID);

    // Navigate away (unmount), receive live update invalidating canonical detail key, then return within 30s
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await client.invalidateQueries({
      queryKey: queryKeys.agentChats.detail(COMPANY_ID, USER_ID, AGENT.id),
    });

    mocks.getChat.mockResolvedValueOnce(freshChat);
    await act(async () => { renderAgentChat(); });
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(mocks.getChat).toHaveBeenCalledTimes(2);
    expect(mocks.getChat).toHaveBeenLastCalledWith(COMPANY_ID, AGENT.id);
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(freshChat.id);
  });

  it("coalesces pointerDown -> onSelect -> AgentChat render warmups to 1x chat-bootstrap per thread across A -> B -> C switches and suppresses window-focus refetches", async () => {
    const agentA: Agent = { ...AGENT, id: "agent-a", name: "Chief of Staff", urlKey: "chief-of-staff" };
    const agentB: Agent = { ...AGENT, id: "agent-b", name: "Codie", urlKey: "codie" };
    const agentC: Agent = { ...AGENT, id: "agent-c", name: "Mayer", urlKey: "mayer" };
    const chatA = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      identifier: "ACME-101",
      companyId: COMPANY_ID,
      conversationAgentId: agentA.id,
      conversationUserId: USER_ID,
      updatedAt: "2026-10-30T12:03:00.000Z",
    } as unknown as Issue;
    const chatB = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
      identifier: "ACME-102",
      companyId: COMPANY_ID,
      conversationAgentId: agentB.id,
      conversationUserId: USER_ID,
      updatedAt: "2026-10-30T12:02:00.000Z",
    } as unknown as Issue;
    const chatC = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
      identifier: "ACME-103",
      companyId: COMPANY_ID,
      conversationAgentId: agentC.id,
      conversationUserId: USER_ID,
      updatedAt: "2026-10-30T12:01:00.000Z",
    } as unknown as Issue;

    mocks.listAgents.mockResolvedValue([agentA, agentB, agentC]);
    mocks.listChats.mockResolvedValue([chatA, chatB, chatC]);
    mocks.getChat.mockImplementation(async (_companyId: string, ref: string) => {
      if (ref === agentA.id || ref === agentA.urlKey) return chatA;
      if (ref === agentB.id || ref === agentB.urlKey) return chatB;
      if (ref === agentC.id || ref === agentC.urlKey) return chatC;
      return null;
    });
    // Return empty items so any unguarded render-body re-trigger would fire a duplicate chat-bootstrap!
    mocks.chatBootstrap.mockResolvedValue({ items: [] });

    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [agentA, agentB, agentC]);
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), [chatA, chatB, chatC]);

    const renderApp = (tick = 0) =>
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/chief-of-staff"]}>
            <div data-tick={tick}>
              <AgentConversationsSidebar />
              <Routes>
                <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
              </Routes>
            </div>
          </MemoryRouter>
        </QueryClientProvider>,
      );

    await act(async () => { renderApp(0); });
    await act(async () => { await Promise.resolve(); });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenLastCalledWith(COMPANY_ID, [chatA.id]);

    // Re-rendering AgentChat for the same thread must not fire another chat-bootstrap.
    await act(async () => { renderApp(1); });
    await act(async () => { renderApp(2); });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);

    // Switch A -> B via pointerDown + click (onSelect) + AgentChat render -> 1x bootstrap for B.
    const linkB = container.querySelector<HTMLAnchorElement>('a[href*="/chats/codie"]');
    expect(linkB).not.toBeNull();
    await act(async () => {
      linkB!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      linkB!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(chatB.id);
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(2);
    expect(mocks.chatBootstrap).toHaveBeenLastCalledWith(COMPANY_ID, [chatB.id]);

    // Switch B -> C via pointerDown + click -> 1x bootstrap for C.
    const linkC = container.querySelector<HTMLAnchorElement>('a[href*="/chats/mayer"]');
    expect(linkC).not.toBeNull();
    await act(async () => {
      linkC!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      linkC!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(chatC.id);
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(3);
    expect(mocks.chatBootstrap).toHaveBeenLastCalledWith(COMPANY_ID, [chatC.id]);

    // Window focus must not trigger refetches for agents or chat even when stale.
    const agentsCallsBeforeFocus = mocks.listAgents.mock.calls.length;
    const chatCallsBeforeFocus = mocks.getChat.mock.calls.length;
    client.invalidateQueries({ queryKey: queryKeys.agents.list(COMPANY_ID), refetchType: "none" });
    client.invalidateQueries({ queryKey: queryKeys.agentChats.detail(COMPANY_ID, USER_ID, agentC.id), refetchType: "none" });
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await Promise.resolve();
    });
    expect(mocks.listAgents.mock.calls.length).toBe(agentsCallsBeforeFocus);
    expect(mocks.getChat.mock.calls.length).toBe(chatCallsBeforeFocus);
  });

  it("forwards AbortSignal in AgentConversationsSidebar historyAgents useQueries", async () => {
    const missingAgentId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const terminatedAgent: Agent = {
      ...AGENT,
      id: missingAgentId,
      name: "Former Teammate",
      urlKey: "former-teammate",
      status: "terminated",
    };
    const historyChat = {
      id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      identifier: "ACME-200",
      companyId: COMPANY_ID,
      conversationAgentId: missingAgentId,
      conversationUserId: USER_ID,
      updatedAt: "2026-10-30T12:00:00.000Z",
    } as unknown as Issue;

    mocks.getAgent.mockResolvedValue(terminatedAgent);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT]);
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), [historyChat]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentConversationsSidebar />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // History-agent detail fetches stay deferred until the active chat paints.
    expect(mocks.getAgent).not.toHaveBeenCalled();

    await act(async () => {
      markAgentChatPainted();
    });
    await flushAnimationFrameWithPerCallbackMicrotasks();
    await flushAnimationFrameWithPerCallbackMicrotasks();

    await vi.waitFor(() => {
      expect(mocks.getAgent).toHaveBeenCalledTimes(1);
    });
    const callArgs = mocks.getAgent.mock.calls[0];
    expect(callArgs?.[0]).toBe(missingAgentId);
    expect(callArgs?.[1]).toBe(COMPANY_ID);
    expect(callArgs?.[2]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("does not fire a redundant chat-bootstrap when switching back to a warm-but-stale chat", async () => {
    const agentA: Agent = { ...AGENT, id: "agent-warm-a", name: "Codie", urlKey: "codie" };
    const agentB: Agent = { ...AGENT, id: "agent-warm-b", name: "Dot", urlKey: "dot" };
    const chatA = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11",
      identifier: "ACME-301",
      companyId: COMPANY_ID,
      conversationAgentId: agentA.id,
      conversationUserId: USER_ID,
      updatedAt: "2026-10-30T12:03:00.000Z",
    } as unknown as Issue;
    const chatB = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12",
      identifier: "ACME-302",
      companyId: COMPANY_ID,
      conversationAgentId: agentB.id,
      conversationUserId: USER_ID,
      updatedAt: "2026-10-30T12:02:00.000Z",
    } as unknown as Issue;

    mocks.listAgents.mockResolvedValue([agentA, agentB]);
    mocks.listChats.mockResolvedValue([chatA, chatB]);
    mocks.getChat.mockImplementation(async (_companyId: string, ref: string) =>
      ref === agentA.id || ref === agentA.urlKey ? chatA : ref === agentB.id || ref === agentB.urlKey ? chatB : null,
    );
    mocks.chatBootstrap.mockResolvedValue({ items: [] });

    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [agentA, agentB]);
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), [chatA, chatB]);

    // Simulate chatA already loaded earlier in this session (all 5 history keys cached with stale timestamp = 1, >30s old).
    client.setQueryData([...queryKeys.issues.activity(chatA.id), "recent"], [], { updatedAt: 1 });
    client.setQueryData([...queryKeys.issues.runs(chatA.id), "recent-window"], { runs: [], hasEarlierRuns: false }, { updatedAt: 1 });
    client.setQueryData(queryKeys.issues.interactions(chatA.id), [], { updatedAt: 1 });
    client.setQueryData(queryKeys.issues.attachments(chatA.id), [], { updatedAt: 1 });
    client.setQueryData(queryKeys.issues.liveRuns(chatA.id), [], { updatedAt: 1 });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/codie"]}>
            <AgentConversationsSidebar />
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => { await Promise.resolve(); });

    // Warm-but-stale chatA must NOT fire a redundant chat-bootstrap.
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();

    // Switching to cold chatB fires 1 bootstrap for chatB.
    const linkB = container.querySelector<HTMLAnchorElement>('a[href*="/chats/dot"]');
    expect(linkB).not.toBeNull();
    await act(async () => {
      linkB!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      linkB!.click();
      await Promise.resolve();
    });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenLastCalledWith(COMPANY_ID, [chatB.id]);

    // Switching back to warm-but-stale chatA fires 0 additional chat-bootstrap calls.
    const linkA = container.querySelector<HTMLAnchorElement>('a[href*="/chats/codie"]');
    expect(linkA).not.toBeNull();
    await act(async () => {
      linkA!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      linkA!.click();
      await Promise.resolve();
    });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
  });

  it("renders immediately from early hard-load agent chat bootstrap while agents and session are pending, with 0 duplicate chat or chat-bootstrap fetches", async () => {
    const chatIssue = {
      id: CHAT_ID,
      identifier: "ACME-99",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
    } as Issue;
    const earlyPayload: EarlyAgentChatBootstrapPayload = {
      companyId: COMPANY_ID,
      userId: USER_ID,
      agentRef: "mayer",
      agent: AGENT,
      chat: chatIssue,
      bootstrap: {
        ref: CHAT_ID,
        issue: chatIssue,
        recentComments: { comments: [], latestCommentId: null, hasMore: false } as never,
        commentInputFacts: [],
        recentActivity: [],
        recentRuns: [],
        interactions: [],
        attachments: [],
        liveRuns: [],
        activeRun: null,
      },
    };

    let resolveEarly!: (value: EarlyAgentChatBootstrapPayload | null) => void;
    let resolveAgents!: (value: Agent[]) => void;
    let resolveSession!: (value: unknown) => void;
    mocks.listAgents.mockImplementation(() => new Promise<Agent[]>((resolve) => { resolveAgents = resolve; }));
    mocks.getSession.mockImplementation(() => new Promise((resolve) => { resolveSession = resolve; }));

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "mayer",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>((resolve) => { resolveEarly = resolve; }),
    };
    adoptHardLoadChatBootstrap(client);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // While early bootstrap is in flight, no speculative GET /chats/:agentRef or chat-bootstrap fires.
    expect(mocks.getChat).not.toHaveBeenCalled();
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();

    // Early bootstrap resolves while BOTH agents and session are still pending!
    await act(async () => {
      resolveEarly(earlyPayload);
      await Promise.resolve();
      await Promise.resolve();
    });

    // AgentChat renders TaskDetailSurface immediately without waiting for agents or session.
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(CHAT_ID);
    expect(mocks.getChat).not.toHaveBeenCalled();
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();

    // When agents and session later settle for the same user, no duplicate requests fire.
    await act(async () => {
      resolveAgents([AGENT]);
      resolveSession({
        session: { id: "s1", userId: USER_ID },
        user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
        sentryDsn: null,
      });
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(CHAT_ID);
    expect(mocks.getChat).not.toHaveBeenCalled();
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();

    // Explicit invalidation still refetches fresh data.
    const updatedChat = { ...chatIssue, title: "Refreshed" } as Issue;
    mocks.getChat.mockResolvedValueOnce(updatedChat);
    await act(async () => {
      await client.invalidateQueries({
        queryKey: queryKeys.agentChats.detail(COMPANY_ID, USER_ID, AGENT.id),
      });
    });
    expect(mocks.getChat).toHaveBeenCalledTimes(1);
    expect(mocks.getChat).toHaveBeenLastCalledWith(COMPANY_ID, AGENT.id);
  });

  it("does not fire chat-bootstrap while early agent-chat bootstrap is in flight even when agentChats.list seeds initialData", async () => {
    const chatIssue = {
      id: CHAT_ID,
      identifier: "ACME-99",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
    } as Issue;
    const earlyPayload: EarlyAgentChatBootstrapPayload = {
      companyId: COMPANY_ID,
      userId: USER_ID,
      agentRef: "mayer",
      agent: AGENT,
      chat: chatIssue,
      bootstrap: {
        ref: CHAT_ID,
        issue: chatIssue,
        recentComments: { comments: [], latestCommentId: null, hasMore: false } as never,
        commentInputFacts: [],
        recentActivity: [],
        recentRuns: [],
        interactions: [],
        attachments: [],
        liveRuns: [],
        activeRun: null,
      },
    };

    // Simulate reload where agents, session, and agentChats.list are already cached
    // (e.g. from persisted saved reads) so useQuery(chat).initialData resolves immediately
    // while the inline early agent-chat bootstrap is still in flight.
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT]);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), [chatIssue]);

    let resolveEarly!: (value: EarlyAgentChatBootstrapPayload | null) => void;
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "mayer",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>((resolve) => { resolveEarly = resolve; }),
    };
    adoptHardLoadChatBootstrap(client);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Must NOT fire chat-bootstrap while early agent-chat bootstrap is in flight,
    // AND downstream TaskDetailSurface readers must share the pending early request
    // instead of firing separate per-endpoint fallbacks!
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();
    const fallbackReader = vi.fn(async () => chatIssue);
    const sharedCorePromise = readFromIssueChatBootstrap(
      client,
      [...queryKeys.issues.detail(CHAT_ID), "core"],
      CHAT_ID,
      (item) => item.issue,
      fallbackReader,
    );

    // Once early bootstrap resolves and seeds the cache, still 0 chat-bootstrap calls
    // and the shared reader resolves from the early payload with 0 fallback calls.
    await act(async () => {
      resolveEarly(earlyPayload);
      await Promise.resolve();
      await Promise.resolve();
    });
    await expect(sharedCorePromise).resolves.toEqual(chatIssue);
    expect(fallbackReader).not.toHaveBeenCalled();
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();
  });

  it("does not attach a different chat to another agent's slow in-flight early bootstrap", async () => {
    const otherAgent: Agent = { ...AGENT, id: "agent-other", name: "Other", urlKey: "other" };
    const otherChat = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      identifier: "ACME-100",
      companyId: COMPANY_ID,
      conversationAgentId: otherAgent.id,
      conversationUserId: USER_ID,
    } as Issue;
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT, otherAgent]);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), [otherChat]);

    // Early bootstrap is in flight for "mayer", NOT "other".
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "mayer",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>(() => {}),
    };
    adoptHardLoadChatBootstrap(client);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/other"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // The unrelated chat must NOT be attached to mayer's pending early request;
    // it starts its own normal chat-bootstrap immediately.
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenCalledWith(COMPANY_ID, [otherChat.id]);
  });

  it("falls back to GET /chats/:agentRef when early bootstrap resolves to null", async () => {
    const chatIssue = {
      id: CHAT_ID,
      identifier: "ACME-100",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
    } as Issue;
    let resolveEarly!: (value: EarlyAgentChatBootstrapPayload | null) => void;
    mocks.getChat.mockResolvedValue(chatIssue);

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "mayer",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>((resolve) => { resolveEarly = resolve; }),
    };
    adoptHardLoadChatBootstrap(client);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      resolveEarly(null);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toContain(CHAT_ID);
    expect(mocks.getChat).toHaveBeenCalledTimes(1);
  });

  it("passes verified early userId and exits draft mode immediately when ensureIssue creates a chat while agents/session are pending", async () => {
    const createdIssue = {
      id: CHAT_ID,
      identifier: "ACME-101",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
    } as Issue;
    const earlyDraftPayload: EarlyAgentChatBootstrapPayload = {
      companyId: COMPANY_ID,
      userId: USER_ID,
      agentRef: "mayer",
      agent: AGENT,
      chat: null,
      bootstrap: null,
    };

    mocks.listAgents.mockImplementation(() => new Promise<Agent[]>(() => {}));
    mocks.getSession.mockImplementation(() => new Promise(() => {}));
    mocks.ensureChat.mockResolvedValue(createdIssue);

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "mayer",
      startedAt: Date.now(),
      promise: Promise.resolve(earlyDraftPayload),
    };
    adoptHardLoadChatBootstrap(client);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const surface = container.querySelector('[data-testid="chat-surface"]');
    expect(surface?.getAttribute("data-user-id")).toBe(USER_ID);
    expect(surface?.textContent).toContain("draft");

    // Creating a conversation while agents & session are still pending immediately exits draft mode.
    const ensureBtn = container.querySelector<HTMLButtonElement>('[data-testid="ensure-chat"]');
    await act(async () => {
      ensureBtn!.click();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toBe(CHAT_ID);
  });

  it("falls back to canonical GET /chats/:agentId when the early bootstrap request stalls past deadline", async () => {
    vi.useFakeTimers();
    const chatIssue = {
      id: CHAT_ID,
      identifier: "ACME-102",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
    } as Issue;
    mocks.getChat.mockResolvedValue(chatIssue);

    // Never-settling early bootstrap promise.
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "mayer",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>(() => {}),
    };
    adoptHardLoadChatBootstrap(client);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/chats/mayer"]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Advance past the share deadline; AgentChat must fall back instead of hanging forever.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAT_BOOTSTRAP_SHARE_DEADLINE_MS + 50);
    });

    expect(container.querySelector('[data-testid="chat-surface"]')?.textContent).toContain(CHAT_ID);
    expect(mocks.getChat).toHaveBeenCalled();
  });
});
