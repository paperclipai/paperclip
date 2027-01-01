import { createRequire } from "node:module";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import {
  readPageContentGates,
  resetPageContentGatesForTest,
} from "@/lib/browser-tracing/page-content-gates";
import { useIssueDetailPageReadiness } from "@/hooks/useIssueDetailReadiness";

const requireFromVitest = createRequire(import.meta.resolve("vitest"));
const { JSDOM } = requireFromVitest("jsdom") as {
  JSDOM: new (html?: string) => { window: Window & typeof globalThis };
};
const dom = new JSDOM("<!doctype html><html><body></body></html>");
const previousGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  Event: globalThis.Event,
  CustomEvent: globalThis.CustomEvent,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
};
Object.defineProperties(globalThis, {
  window: { configurable: true, writable: true, value: dom.window },
  document: { configurable: true, writable: true, value: dom.window.document },
  HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
  Element: { configurable: true, writable: true, value: dom.window.Element },
  Node: { configurable: true, writable: true, value: dom.window.Node },
  Event: { configurable: true, writable: true, value: dom.window.Event },
  CustomEvent: { configurable: true, writable: true, value: dom.window.CustomEvent },
});

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user-1";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const SECOND_AGENT_ID = "44444444-4444-4444-8444-444444444444";
const ISSUE_ID = "33333333-3333-4333-8333-333333333333";

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  getAgent: vi.fn(),
  getSession: vi.fn(),
  getAgentChat: vi.fn(),
  ensureAgentChat: vi.fn(),
  greetAgentChat: vi.fn(),
  startIssueChatBootstrap: vi.fn(),
  surfacePaintedAt: null as number | null,
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mocks.listAgents(...args),
    get: (...args: unknown[]) => mocks.getAgent(...args),
  },
}));

vi.mock("@/api/agentChats", () => ({
  agentChatsApi: {
    get: (...args: unknown[]) => mocks.getAgentChat(...args),
    ensure: (...args: unknown[]) => mocks.ensureAgentChat(...args),
    greet: (...args: unknown[]) => mocks.greetAgentChat(...args),
  },
}));

vi.mock("@/api/companies-query", () => ({
  accountSessionQueryOptions: {
    queryKey: ["auth", "session"],
    queryFn: () => mocks.getSession(),
    retry: false,
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "ACME" },
    companies: [{ id: COMPANY_ID, issuePrefix: "ACME" }],
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  DOCUMENT_TITLE_SEPARATOR: " · ",
  useOptionalBreadcrumbs: () => null,
}));

vi.mock("@/hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("@/hooks/useAgentPrewarm", () => ({
  useAgentPrewarm: () => undefined,
}));

vi.mock("@/lib/recent-agent-chats", () => ({
  recordAgentChatVisit: () => undefined,
}));

vi.mock("@/lib/issue-chat-bootstrap", () => ({
  CHAT_BOOTSTRAP_SHARE_DEADLINE_MS: 1500,
  awaitEarlyAgentChatBootstrap: vi.fn(),
  getAdoptedEarlyAgentChatBootstrap: () => null,
  registerEarlyAgentChatBootstrapAliases: () => undefined,
  startIssueChatBootstrap: (...args: unknown[]) => mocks.startIssueChatBootstrap(...args),
}));

vi.mock("@/lib/connectivity", () => ({
  useConnectivity: () => ({ status: "online" }),
  useConnectivityStore: () => ({
    getSnapshot: () => ({ status: "online" }),
    probeNow: vi.fn(),
  }),
}));

vi.mock("@/lib/router", async () => await import("react-router-dom"));

vi.mock("./IssueDetail", () => ({
  TaskDetailSurface: ({
    conversation,
  }: {
    conversation?: {
      agent: Agent;
      issue: Issue | null;
      onReady?: () => void;
    };
  }) => {
    useIssueDetailPageReadiness({
      issueId: conversation?.issue?.id,
      contentPaintedAt: mocks.surfacePaintedAt,
      navigationGeneration: 1,
      onReady: conversation?.onReady,
    });
    return (
      <div data-testid="task-detail-surface">
        {conversation?.issue?.id ?? "draft"}
      </div>
    );
  },
}));

import { AgentChat } from "./AgentChat";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAgent(): Agent {
  return {
    id: AGENT_ID,
    companyId: COMPANY_ID,
    name: "CEO",
    urlKey: "ceo",
    role: "ceo",
    status: "idle",
  } as unknown as Agent;
}

function makeConversationIssue(): Issue {
  return {
    id: ISSUE_ID,
    companyId: COMPANY_ID,
    identifier: "ACME-1",
    title: "Chat with CEO",
    status: "in_review",
    conversationAgentId: AGENT_ID,
    conversationUserId: USER_ID,
  } as unknown as Issue;
}

async function flushMicrotasks() {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("AgentChat page readiness gate", () => {
  let container: HTMLDivElement;
  let root: Root;
  let rafQueue: FrameRequestCallback[];
  let originalRaf: typeof window.requestAnimationFrame;
  let originalCancelRaf: typeof window.cancelAnimationFrame;
  let originalGlobalRaf: typeof globalThis.requestAnimationFrame;
  let originalGlobalCancelRaf: typeof globalThis.cancelAnimationFrame;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetPageContentGatesForTest();
    mocks.surfacePaintedAt = null;
    rafQueue = [];
    originalRaf = dom.window.requestAnimationFrame;
    originalCancelRaf = dom.window.cancelAnimationFrame;
    originalGlobalRaf = globalThis.requestAnimationFrame;
    originalGlobalCancelRaf = globalThis.cancelAnimationFrame;
    const stubRaf = ((callback: FrameRequestCallback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    }) as typeof window.requestAnimationFrame;
    const stubCancelRaf = vi.fn();
    dom.window.requestAnimationFrame = stubRaf;
    dom.window.cancelAnimationFrame = stubCancelRaf;
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: stubRaf,
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: stubCancelRaf,
    });
    container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    dom.window.requestAnimationFrame = originalRaf;
    dom.window.cancelAnimationFrame = originalCancelRaf;
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: originalGlobalRaf,
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: originalGlobalCancelRaf,
    });
    vi.restoreAllMocks();
    resetPageContentGatesForTest();
  });

  afterAll(() => {
    Object.defineProperties(globalThis, {
      window: { configurable: true, writable: true, value: previousGlobals.window },
      document: { configurable: true, writable: true, value: previousGlobals.document },
      HTMLElement: { configurable: true, writable: true, value: previousGlobals.HTMLElement },
      Element: { configurable: true, writable: true, value: previousGlobals.Element },
      Node: { configurable: true, writable: true, value: previousGlobals.Node },
      Event: { configurable: true, writable: true, value: previousGlobals.Event },
      CustomEvent: { configurable: true, writable: true, value: previousGlobals.CustomEvent },
      requestAnimationFrame: {
        configurable: true,
        writable: true,
        value: previousGlobals.requestAnimationFrame,
      },
      cancelAnimationFrame: {
        configurable: true,
        writable: true,
        value: previousGlobals.cancelAnimationFrame,
      },
    });
  });

  async function flushTwoAnimationFrames() {
    await act(async () => {
      const firstBatch = rafQueue.splice(0);
      firstBatch.forEach((callback) => callback(16));
    });
    await act(async () => {
      const secondBatch = rafQueue.splice(0);
      secondBatch.forEach((callback) => callback(32));
    });
  }

  function renderAgentChat(initialEntry = "/ACME/chats/ceo") {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    return queryClient;
  }

  it("holds a pending content gate across agents and chat loading, then hands off seamlessly to TaskDetailSurface until paint", async () => {
    const agentsDeferred = deferred<Agent[]>();
    const chatDeferred = deferred<Issue | null>();
    mocks.listAgents.mockReturnValue(agentsDeferred.promise);
    mocks.getSession.mockResolvedValue({ user: { id: USER_ID } });
    mocks.getAgentChat.mockReturnValue(chatDeferred.promise);

    renderAgentChat();
    await flushMicrotasks();

    expect(container.textContent).toContain("Loading conversation");
    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 1,
      lastContentReadyAt: null,
    });

    await act(async () => {
      agentsDeferred.resolve([makeAgent()]);
    });
    await flushMicrotasks();

    expect(container.textContent).toContain("Loading conversation");
    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 1,
      lastContentReadyAt: null,
    });

    await act(async () => {
      chatDeferred.resolve(makeConversationIssue());
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="task-detail-surface"]')?.textContent).toBe(ISSUE_ID);
    expect(readPageContentGates().contentCount).toBe(1);
    expect(readPageContentGates().pendingContentCount).toBe(1);
    expect(readPageContentGates().lastContentReadyAt).toBeNull();

    mocks.surfacePaintedAt = 245.5;
    renderAgentChat();
    await flushMicrotasks();

    await act(async () => {
      agentsDeferred.resolve([makeAgent()]);
      chatDeferred.resolve(makeConversationIssue());
    });
    await flushMicrotasks();

    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 0,
      lastContentReadyAt: 245.5,
    });
  });

  it("settles the content gate after paint when opening a draft agent chat with no persisted conversation issue yet", async () => {
    mocks.listAgents.mockResolvedValue([makeAgent()]);
    mocks.getSession.mockResolvedValue({ user: { id: USER_ID } });
    mocks.getAgentChat.mockResolvedValue(null);

    renderAgentChat();
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="task-detail-surface"]')?.textContent).toBe("draft");
    expect(readPageContentGates().contentCount).toBe(1);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    await flushTwoAnimationFrames();

    const settled = readPageContentGates();
    expect(settled.contentCount).toBe(1);
    expect(settled.pendingContentCount).toBe(0);
    expect(settled.lastContentReadyAt).not.toBeNull();
  });

  it("settles the content gate cleanly on terminal Agent not found and query error states", async () => {
    mocks.listAgents.mockResolvedValue([]);
    mocks.getSession.mockResolvedValue({ user: { id: USER_ID } });
    mocks.getAgentChat.mockResolvedValue(null);

    renderAgentChat("/ACME/chats/missing-agent");
    await flushMicrotasks();

    expect(container.textContent).toContain("Agent not found.");
    await flushTwoAnimationFrames();

    const notFoundGates = readPageContentGates();
    expect(notFoundGates.contentCount).toBe(1);
    expect(notFoundGates.pendingContentCount).toBe(0);
    expect(notFoundGates.lastContentReadyAt).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
    resetPageContentGatesForTest();
    root = createRoot(container);

    mocks.listAgents.mockRejectedValue(new Error("Roster unavailable"));
    renderAgentChat("/ACME/chats/ceo");
    await flushMicrotasks();
    await flushTwoAnimationFrames();

    const errorGates = readPageContentGates();
    expect(errorGates.contentCount).toBe(1);
    expect(errorGates.pendingContentCount).toBe(0);
    expect(errorGates.lastContentReadyAt).not.toBeNull();
  });

  it("resets the content gate and records a fresh paint timestamp on mounted navigation between cached draft chats", async () => {
    const secondAgent: Agent = {
      id: SECOND_AGENT_ID,
      companyId: COMPANY_ID,
      name: "CTO",
      urlKey: "cto",
      role: "cto",
      status: "idle",
    } as unknown as Agent;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    queryClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [makeAgent(), secondAgent]);
    queryClient.setQueryData(["auth", "session"], { user: { id: USER_ID } });
    queryClient.setQueryData(queryKeys.agentChats.detail(COMPANY_ID, USER_ID, AGENT_ID), null);
    queryClient.setQueryData(queryKeys.agentChats.detail(COMPANY_ID, USER_ID, SECOND_AGENT_ID), null);

    let navigateTo!: (path: string) => void;
    function NavigationDriver() {
      const navigate = useNavigate();
      navigateTo = (path: string) => {
        navigate(path);
      };
      return null;
    }

    let nowValue = 500;
    vi.spyOn(performance, "now").mockImplementation(() => nowValue);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/ACME/chats/ceo"]}>
            <NavigationDriver />
            <Routes>
              <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 1,
      lastContentReadyAt: null,
    });

    nowValue = 620;
    await flushTwoAnimationFrames();
    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 0,
      lastContentReadyAt: 620,
    });

    act(() => {
      navigateTo("/ACME/chats/cto");
    });

    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 1,
      lastContentReadyAt: null,
    });

    nowValue = 910;
    await flushTwoAnimationFrames();
    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 0,
      lastContentReadyAt: 910,
    });
  });
});
