// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { AgentConversationsSidebar } from "./AgentConversationsSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  pathname: "/ISS/dashboard",
  companyId: "company-1",
  userId: "user-1",
  agents: [] as Agent[],
  agentsIsSuccess: true,
  chats: [] as Issue[],
  lastUnreadMessageCounts: undefined as Map<string, number> | undefined,
  getAgent: vi.fn(),
  usePreloadTaskChats: vi.fn(),
  startIssueChatBootstrap: vi.fn(),
  loadIssueChatBootstraps: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    get: (...args: unknown[]) => state.getAgent(...args),
  },
}));

vi.mock("@/hooks/useChatInitialLoadSettled", () => ({
  useChatInitialLoadSettled: () => true,
}));

vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: state.pathname, search: "", hash: "" }),
  useNavigate: () => state.navigate,
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewAgent: vi.fn() }),
}));

vi.mock("@/hooks/useResourceMemberships", () => ({
  useResourceMemberships: () => ({ isSuccess: true, data: [] }),
  resourceMembershipState: () => "member",
}));

vi.mock("./AgentChatPin", () => ({
  AgentChatPin: () => null,
  agentChatPinKey: (companyId: string, id: string) => `agent-chat:${companyId}:${id}`,
  useAgentChatPins: () => ({ orderedKeys: [], error: null, reorder: vi.fn() }),
}));

vi.mock("@/hooks/useAgentChatNavigation", () => ({
  useAgentChatNavigation: () => ({
    companyId: state.companyId,
    userId: state.userId,
    agents: {
      data: state.agents,
      isSuccess: state.agentsIsSuccess,
      isPending: !state.agentsIsSuccess,
      isError: false,
      error: null,
      refetch: vi.fn(),
    },
    chats: { data: state.chats, isSuccess: true, isPending: false, isError: false, error: null, refetch: vi.fn() },
    session: { data: { user: { id: state.userId } }, isSuccess: true, isPending: false, isError: false, error: null, refetch: vi.fn() },
  }),
  useOpenAgentChat: () => vi.fn(),
}));

vi.mock("@/hooks/usePreloadTaskChats", () => ({
  topTaskTargets: <T,>(items: Iterable<T>, taskOf: (item: T) => { id: string; identifier: string | null } | null) => {
    const out: { id: string; identifier: string | null }[] = [];
    for (const item of items) {
      const task = taskOf(item);
      if (task) out.push(task);
    }
    return out;
  },
  usePreloadTaskChats: (...args: unknown[]) => state.usePreloadTaskChats(...args),
}));

vi.mock("@/lib/issue-chat-bootstrap", () => ({
  startIssueChatBootstrap: (...args: unknown[]) => state.startIssueChatBootstrap(...args),
  loadIssueChatBootstraps: (...args: unknown[]) => state.loadIssueChatBootstraps(...args),
}));

vi.mock("@/lib/issueDetailCache", () => ({
  isColdIssueChat: () => true,
}));

vi.mock("./AgentConversationSidebar", () => ({
  AgentConversationSidebar: ({
    agents,
    unreadMessageCounts,
    onSelect,
  }: {
    agents: Agent[];
    unreadMessageCounts?: Map<string, number>;
    onSelect: (agent: Agent) => void;
  }) => {
    state.lastUnreadMessageCounts = unreadMessageCounts;
    return (
      <nav data-testid="mock-conversation-sidebar">
        {agents.map((agent) => (
          <a
            key={agent.id}
            href={`/ISS/chats/${encodeURIComponent(agent.urlKey)}`}
            onClick={(event) => {
              event.preventDefault();
              onSelect(agent);
            }}
          >
            {agent.name}
          </a>
        ))}
      </nav>
    );
  },
}));

function makeAgent(overrides: Partial<Agent> & { id: string; name: string; urlKey: string }): Agent {
  return {
    companyId: state.companyId,
    role: "general",
    title: null,
    status: "active",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    ...overrides,
  } as Agent;
}

function makeChat(id: string, identifier: string, agentId: string, unreadMessageCount = 0): Issue {
  return {
    id,
    identifier,
    companyId: state.companyId,
    conversationAgentId: agentId,
    unreadMessageCount,
    title: `Chat ${identifier}`,
    status: "todo",
  } as unknown as Issue;
}

describe("AgentConversationsSidebar preload gating", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    state.pathname = "/ISS/dashboard";
    state.agents = [makeAgent({ id: "agent-1", name: "Codie", urlKey: "codie" })];
    state.agentsIsSuccess = true;
    state.chats = [makeChat("issue-1", "ISS-1", "agent-1")];
    state.lastUnreadMessageCounts = undefined;
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  const renderSidebar = () =>
    act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AgentConversationsSidebar />
        </QueryClientProvider>,
      );
    });

  it("gates batch usePreloadTaskChats to /chats routes while preserving click foreground bootstrap on /dashboard", async () => {
    state.pathname = "/ISS/dashboard";
    await renderSidebar();

    expect(state.usePreloadTaskChats).toHaveBeenCalledWith(
      "company-1",
      [],
      false,
      { cooldownScope: "agent-conversations" },
    );

    const link = container.querySelector<HTMLAnchorElement>('a[href="/ISS/chats/codie"]');
    expect(link).not.toBeNull();
    await act(async () => {
      link!.click();
    });
    expect(state.startIssueChatBootstrap).toHaveBeenCalledWith(
      queryClient,
      "company-1",
      "issue-1",
      ["issue-1", "ISS-1"],
    );

    state.usePreloadTaskChats.mockClear();
    state.pathname = "/ISS/chats/codie";
    await renderSidebar();

    expect(state.usePreloadTaskChats).toHaveBeenCalledWith(
      "company-1",
      [{ id: "issue-1", identifier: "ISS-1" }],
      true,
      { cooldownScope: "agent-conversations" },
    );
  });

  it("does not load agents that the chat list already reports as terminated", async () => {
    const activeAgent = makeAgent({ id: "agent-1", name: "Codie", urlKey: "codie", status: "active" });
    const unlistedAgent = makeAgent({ id: "agent-4", name: "Dot 4", urlKey: "dot-4", status: "active" });
    state.agents = [activeAgent];
    state.chats = [
      { ...makeChat("issue-3", "ISS-3", "agent-3"), conversationAgentStatus: "terminated" },
      { ...makeChat("issue-4", "ISS-4", "agent-4"), conversationAgentStatus: "active" },
    ];
    state.getAgent.mockResolvedValue(unlistedAgent);

    await renderSidebar();
    await vi.waitFor(() => expect(state.getAgent).toHaveBeenCalled());

    expect(state.getAgent.mock.calls.map(([id]) => id)).toEqual(["agent-4"]);
  });

  it("excludes terminated agents from orderedAgents and chat preloads even when they have chat history or match the active route", async () => {
    const activeAgent = makeAgent({ id: "agent-1", name: "Codie", urlKey: "codie", status: "active" });
    const terminatedRosterAgent = makeAgent({ id: "agent-2", name: "Dot 2", urlKey: "dot-2", status: "terminated" });
    const terminatedHistoryAgent = makeAgent({ id: "agent-3", name: "Dot 3", urlKey: "dot-3", status: "terminated" });

    state.pathname = "/ISS/chats/agent-3";
    state.agents = [activeAgent, terminatedRosterAgent];
    state.chats = [
      makeChat("issue-3", "ISS-3", terminatedHistoryAgent.id),
      makeChat("issue-2", "ISS-2", terminatedRosterAgent.id),
      makeChat("issue-1", "ISS-1", activeAgent.id),
    ];
    state.getAgent.mockResolvedValue(terminatedHistoryAgent);

    await renderSidebar();
    await vi.waitFor(() => {
      expect(state.getAgent).toHaveBeenCalledWith("agent-3", "company-1", expect.anything());
    });
    await act(async () => {
      await Promise.resolve();
    });

    const renderedNames = [...container.querySelectorAll<HTMLAnchorElement>('[data-testid="mock-conversation-sidebar"] a')]
      .map((anchor) => anchor.textContent);
    expect(renderedNames).toEqual(["Codie"]);

    const lastPreloadCall = state.usePreloadTaskChats.mock.calls.at(-1);
    expect(lastPreloadCall).toEqual([
      "company-1",
      [{ id: "issue-1", identifier: "ISS-1" }],
      true,
      { cooldownScope: "agent-conversations" },
    ]);
  });

  it("omits unread counts for history agents whose lookup fails and gates preloads until the roster succeeds", async () => {
    const activeAgent = makeAgent({ id: "agent-1", name: "Codie", urlKey: "codie", status: "active" });

    state.pathname = "/ISS/chats/codie";
    state.agents = [];
    state.agentsIsSuccess = false;
    state.chats = [
      makeChat("issue-3", "ISS-3", "agent-missing", 4),
      makeChat("issue-1", "ISS-1", activeAgent.id, 2),
    ];

    await renderSidebar();

    expect(state.lastUnreadMessageCounts?.size).toBe(0);
    expect(state.usePreloadTaskChats).toHaveBeenLastCalledWith(
      "company-1",
      [],
      false,
      { cooldownScope: "agent-conversations" },
    );

    state.agents = [activeAgent];
    state.agentsIsSuccess = true;
    state.getAgent.mockRejectedValueOnce(new Error("agent fetch failed"));

    await renderSidebar();
    await vi.waitFor(() => {
      expect(state.getAgent).toHaveBeenCalledWith("agent-missing", "company-1", expect.anything());
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(state.lastUnreadMessageCounts).toEqual(new Map([[activeAgent.id, 2]]));
    expect(state.usePreloadTaskChats).toHaveBeenLastCalledWith(
      "company-1",
      [{ id: "issue-1", identifier: "ISS-1" }],
      true,
      { cooldownScope: "agent-conversations" },
    );
  });
});
