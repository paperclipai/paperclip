// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, CompactIssue, Issue } from "@paperclipai/shared";
import { AgentChatReadProvider, useAgentChatRead } from "@/hooks/useAgentChatRead";
import { useOpenAgentChat } from "@/hooks/useAgentChatNavigation";
import { AgentConversationsSidebar } from "@/components/AgentConversationsSidebar";
import { AgentTasksPanel, filterCompactAgentTasks } from "@/components/chat/AgentWorkPanels";
import { resetIssueChatBootstrapsForTest } from "@/lib/issue-chat-bootstrap";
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

const mocks = vi.hoisted(() => ({
  markRead: vi.fn(),
  list: vi.fn(),
  listCompact: vi.fn(),
  ensureChat: vi.fn(),
  getChat: vi.fn(),
  listChats: vi.fn(),
  listAgents: vi.fn(),
  getSession: vi.fn(),
  chatBootstrap: vi.fn(),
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
    get: vi.fn(),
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
  TaskDetailSurface: ({ conversation }: { conversation?: { issue: Issue | null } }) => (
    <div data-testid="chat-surface">{conversation?.issue?.id ?? "draft"}</div>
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
    pins: [],
    keys: new Set<string>(),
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
    mocks.getSession.mockReset().mockResolvedValue({
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    mocks.chatBootstrap.mockReset().mockResolvedValue({ items: [] });

    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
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

  it("sends 0 POST /issues/:id/read when an already-read chat mounts unscrolled/concealed on frame 1 and reveals at bottom on a later frame", async () => {
    let atBottom = false;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => (atBottom ? 100 : 300));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentChatReadProvider
            issueId={CHAT_ID}
            companyId={COMPANY_ID}
            userId={USER_ID}
            isUnreadForMe={false}
            initialLastReadAt="2026-10-30T12:00:00.000Z"
          >
            <div className="task-chat-scroll-viewport">
              <ChatBubble id={MSG_1} createdAt="2026-10-30T12:00:00.000Z" />
              <ChatBubble id={MSG_2} createdAt="2026-10-30T12:01:00.000Z" />
            </div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );
    });

    // Frame 1: viewport is still unscrolled (scrollHeight 300 > clientHeight 100)
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).not.toHaveBeenCalled();

    // Later reveal frame: viewport scrolls to bottom and dispatches scroll
    atBottom = true;
    const viewport = container.querySelector(".task-chat-scroll-viewport")!;
    await act(async () => {
      viewport.dispatchEvent(new Event("scroll"));
    });
    await flushAnimationFrameWithPerCallbackMicrotasks();

    expect(mocks.markRead).not.toHaveBeenCalled();
  });

  it("marks a short unread conversation read as soon as its [inert] reveal wrapper becomes visible without requiring a scroll event", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentChatReadProvider
            issueId={CHAT_ID}
            companyId={COMPANY_ID}
            userId={USER_ID}
            isUnreadForMe={true}
          >
            <div data-testid="concealed-shell" inert>
              <div className="task-chat-scroll-viewport">
                <ChatBubble id={MSG_1} createdAt="2026-10-30T12:01:00.000Z" />
              </div>
            </div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );
    });

    // While inert, initial frame check skips marking read
    await flushAnimationFrameWithPerCallbackMicrotasks();
    expect(mocks.markRead).not.toHaveBeenCalled();

    // Removing inert (short conversation fits viewport, so no scroll event fires) schedules read check automatically
    const shell = container.querySelector('[data-testid="concealed-shell"]')!;
    await act(async () => {
      shell.removeAttribute("inert");
      await Promise.resolve();
    });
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
          <AgentChatReadProvider
            issueId={CHAT_ID}
            companyId={COMPANY_ID}
            userId={USER_ID}
            isUnreadForMe={true}
          >
            <div className="task-chat-scroll-viewport">
              <ChatBubble id={MSG_1} createdAt="2026-10-30T12:01:00.000Z" />
              <ChatBubble id={MSG_2} createdAt="2026-10-30T12:02:00.000Z" />
            </div>
          </AgentChatReadProvider>
        </QueryClientProvider>,
      );
    });

    // Tick 1 in frame: MSG_1 is visible, MSG_2 is still below fold; microtasks run before next rAF
    const viewport = container.querySelector(".task-chat-scroll-viewport")!;
    await act(async () => {
      viewport.dispatchEvent(new Event("scroll"));
      await Promise.resolve();
    });

    // Tick 2 in same frame (before next rAF): layout settles so MSG_2 enters bottom viewport
    secondVisible = true;
    await act(async () => {
      viewport.dispatchEvent(new Event("scroll"));
      await Promise.resolve();
    });

    // Now the animation frame flushes once for MSG_2
    await flushAnimationFrameWithPerCallbackMicrotasks();

    expect(mocks.markRead).toHaveBeenCalledTimes(1);
    expect(mocks.markRead).toHaveBeenCalledWith(CHAT_ID, MSG_2);
  });

  it("preloads top visible existing conversations in AgentConversationsSidebar and warms on 120ms hover dwell or pointerdown while ignoring brief hover sweeps", async () => {
    vi.useFakeTimers();
    const secondAgent: Agent = { ...AGENT, id: "agent-2", name: "Builder", urlKey: "builder" };
    const thirdAgent: Agent = { ...AGENT, id: "agent-3", name: "Reviewer", urlKey: "reviewer" };
    const firstChat = {
      id: CHAT_ID,
      identifier: "ACME-1",
      companyId: COMPANY_ID,
      conversationAgentId: AGENT.id,
      conversationUserId: USER_ID,
      updatedAt: new Date("2026-10-30T12:05:00.000Z"),
    } as Issue;
    const secondChat = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      identifier: "ACME-2",
      companyId: COMPANY_ID,
      conversationAgentId: secondAgent.id,
      conversationUserId: USER_ID,
      updatedAt: new Date("2026-10-30T12:04:00.000Z"),
    } as Issue;
    const thirdChat = {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      identifier: "ACME-3",
      companyId: COMPANY_ID,
      conversationAgentId: thirdAgent.id,
      conversationUserId: USER_ID,
      updatedAt: new Date("2026-10-30T12:03:00.000Z"),
    } as Issue;

    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT, secondAgent, thirdAgent]);
    client.setQueryData(queryKeys.agentChats.list(COMPANY_ID, USER_ID), [firstChat, secondChat, thirdChat]);
    client.setQueryData(queryKeys.resourceMemberships.mine(COMPANY_ID), []);
    mocks.listAgents.mockResolvedValue([AGENT, secondAgent, thirdAgent]);
    mocks.listChats.mockResolvedValue([firstChat, secondChat, thirdChat]);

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

    // Background warmup runs after page settles + rAF
    await flushAnimationFrameWithPerCallbackMicrotasks();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    await flushAnimationFrameWithPerCallbackMicrotasks();

    expect(mocks.chatBootstrap).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.arrayContaining([firstChat.id, secondChat.id, thirdChat.id]),
    );

    // Reset bootstrap tracking so we can verify hover sweep (<120ms) vs hover dwell (>=120ms) and pointerdown
    resetIssueChatBootstrapsForTest();
    mocks.chatBootstrap.mockClear();

    const builderLink = container.querySelector<HTMLAnchorElement>('a[aria-label="Open chat with Builder"]')!;
    const reviewerLink = container.querySelector<HTMLAnchorElement>('a[aria-label="Open chat with Reviewer"]')!;
    expect(builderLink).toBeTruthy();
    expect(reviewerLink).toBeTruthy();

    // Brief 50ms hover sweep across Builder -> 0 requests
    act(() => {
      builderLink.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    act(() => {
      builderLink.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(mocks.chatBootstrap).not.toHaveBeenCalled();

    // 120ms hover dwell on Builder -> warms Builder's chat bootstrap
    act(() => {
      builderLink.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(130);
    });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenCalledWith(COMPANY_ID, [secondChat.id]);

    // Pointerdown on Reviewer -> warms Reviewer's chat bootstrap immediately without waiting 120ms
    mocks.chatBootstrap.mockClear();
    act(() => {
      reviewerLink.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.chatBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.chatBootstrap).toHaveBeenCalledWith(COMPANY_ID, [thirdChat.id]);
  });
});
