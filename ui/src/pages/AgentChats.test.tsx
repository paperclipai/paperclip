// @vitest-environment jsdom

import { act, lazy, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { AgentChats } from "./AgentChats";
import { recordAgentChatVisit } from "@/lib/recent-agent-chats";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockNavState = vi.hoisted(() => ({
  companyId: "company-1" as string | null,
  userId: "user-1" as string | null,
  enabled: true,
  loaded: true,
  agentsData: [] as Agent[],
  chatsData: [] as Issue[],
}));

const mockPrimaryState = vi.hoisted(() => ({
  primaryAgentId: null as string | null,
  loading: false,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/hooks/usePageContentReady", () => ({
  usePageContentReady: vi.fn(),
}));

vi.mock("@/components/primary-agent/PrimaryAgentPresentation", () => ({
  usePrimaryAgentPresentation: () => ({
    primaryAgentId: mockPrimaryState.primaryAgentId,
    loading: mockPrimaryState.loading,
  }),
}));

vi.mock("@/hooks/useAgentChatNavigation", () => ({
  useAgentChatNavigation: () => ({
    companyId: mockNavState.companyId,
    userId: mockNavState.userId,
    enabled: mockNavState.enabled,
    loaded: mockNavState.loaded,
    agents: {
      data: mockNavState.agentsData,
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    },
    chats: {
      data: mockNavState.chatsData,
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    },
    session: {
      data: { user: { id: mockNavState.userId } },
      isPending: false,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: vi.fn(),
    },
  }),
  useOpenAgentChat: () => vi.fn(),
}));

const makeAgent = (overrides: Partial<Agent> & { id: string; name: string }): Agent =>
  ({
    companyId: "company-1",
    urlKey: overrides.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    role: "general",
    title: null,
    status: "active",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    ...overrides,
  }) as Agent;

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

describe("AgentChats route entry", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    mockNavState.companyId = "company-1";
    mockNavState.userId = "user-1";
    mockNavState.enabled = true;
    mockNavState.loaded = true;
    mockNavState.agentsData = [
      makeAgent({ id: "agent-terminated", name: "Old Bot", urlKey: "old-bot", status: "terminated" }),
      makeAgent({ id: "agent-pending", name: "Pending Bot", urlKey: "pending-bot", status: "pending_approval" }),
      makeAgent({ id: "agent-first-active", name: "First Active", urlKey: "first-active", status: "active" }),
      makeAgent({ id: "agent-primary", name: "Primary Agent", urlKey: "primary-agent", status: "active" }),
      makeAgent({ id: "agent-recent", name: "Recent Agent", urlKey: "recent-agent", status: "active" }),
    ];
    mockNavState.chatsData = [];
    mockPrimaryState.primaryAgentId = null;
    mockPrimaryState.loading = false;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  function renderChatsRoute() {
    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/chats"]}>
          <Routes>
            <Route path="/:companyPrefix/chats" element={<AgentChats />} />
            <Route path="/:companyPrefix/chats/:agentRef" element={<LocationProbe />} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>,
      );
    });
  }

  it("redirects to the first eligible agent by default without a primary agent, skipping terminated and pending_approval agents", () => {
    renderChatsRoute();

    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAP/chats/first-active");
  });

  it("stays on the picker when no eligible agent exists", () => {
    mockNavState.agentsData = [
      makeAgent({ id: "agent-terminated", name: "Old Bot", urlKey: "old-bot", status: "terminated" }),
      makeAgent({ id: "agent-pending", name: "Pending Bot", urlKey: "pending-bot", status: "pending_approval" }),
    ];

    renderChatsRoute();

    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAP/chats");
    expect(container.textContent).toContain("Who would you like to talk to?");
  });

  it("preserves primary agent precedence over the fallback", () => {
    mockPrimaryState.primaryAgentId = "agent-primary";

    renderChatsRoute();

    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAP/chats/primary-agent");
  });

  it("preserves recent chat precedence over both primary agent and fallback", () => {
    mockPrimaryState.primaryAgentId = "agent-primary";
    recordAgentChatVisit("company-1", "user-1", "agent-recent", null);

    renderChatsRoute();

    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAP/chats/recent-agent");
  });

  it("opens the chat when Chat is clicked again while the chat page is still loading", async () => {
    mockNavState.userId = "user-without-visits";
    let finishLoading!: () => void;
    const loading = new Promise<void>((resolve) => { finishLoading = resolve; });
    const SlowChat = lazy(async () => { await loading; return { default: LocationProbe }; });
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/chats"]}>
          <Link to="/PAP/chats">Chat</Link>
          <Suspense fallback={null}>
            <Routes>
              <Route path="/:companyPrefix/chats" element={<AgentChats />} />
              <Route path="/:companyPrefix/chats/:agentRef" element={<SlowChat />} />
            </Routes>
          </Suspense>
        </MemoryRouter>,
      );
    });
    await act(async () => container.querySelector("a")!.click());
    await act(async () => finishLoading());

    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAP/chats/first-active");
  });
});
