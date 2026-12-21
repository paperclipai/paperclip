// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { CompanyProvider } from "@/context/CompanyContext";
import { DialogProvider } from "@/context/DialogContext";
import { PanelProvider } from "@/context/PanelContext";
import { ThemeProvider } from "@/context/ThemeContext";
import { ToastProvider } from "@/context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { CloudAccessGate } from "@/components/CloudAccessGate";
import { RouteErrorBoundary } from "@/components/RouteErrorBoundary";
import { ShellConfigurationGate } from "@/components/ShellConfigurationGate";
import { EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL } from "@/lib/issue-detail-preload-events";
import {
  adoptHardLoadChatBootstrap,
  resetIssueChatBootstrapsForTest,
  type EarlyAgentChatBootstrapPayload,
} from "@/lib/issue-chat-bootstrap";
import { preloadRouteChunkForPathname } from "@/lib/route-chunk-preload";
import { queryKeys } from "@/lib/queryKeys";
import { __liveUpdatesTestUtils } from "@/context/LiveUpdatesProvider";
import { AgentChat } from "./AgentChat";

const { CompanyLiveConnectionContext } = __liveUpdatesTestUtils;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-reveal-1";
const USER_ID = "user-reveal-1";
const CHAT_ID = "44444444-4444-4444-8444-444444444444";
const COMMENT_ID = "55555555-5555-4555-8555-555555555555";

const AGENT: Agent = {
  id: "agent-reveal-1",
  companyId: COMPANY_ID,
  name: "Builder",
  urlKey: "builder",
  role: "engineer",
  title: "Engineer",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "claude_local",
  adapterConfig: {},
  runtimeConfig: {},
  defaultEnvironmentId: "env-1",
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

const CHAT_ISSUE: Issue = {
  id: CHAT_ID,
  companyId: COMPANY_ID,
  projectId: null,
  projectWorkspaceId: null,
  goalId: null,
  parentId: null,
  title: "Chat with Builder",
  description: null,
  status: "in_progress",
  priority: "medium",
  reviewPolicy: null,
  assigneeAgentId: AGENT.id,
  assigneeUserId: null,
  responsibleUserId: null,
  checkoutRunId: null,
  executionRunId: null,
  executionAgentNameKey: null,
  executionLockedAt: null,
  createdByAgentId: null,
  createdByUserId: USER_ID,
  issueNumber: 101,
  identifier: "ACME-101",
  originKind: "agent_chat",
  originId: null,
  originRunId: null,
  conversationAgentId: AGENT.id,
  conversationUserId: USER_ID,
  requestDepth: 0,
  billingCode: null,
  assigneeAdapterOverrides: null,
  executionPolicy: null,
  executionState: null,
  startedAt: null,
  completedAt: null,
  cancelledAt: null,
  hiddenAt: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
  documentSummaries: [],
  workProducts: [],
  planDocument: null,
  blockedBy: [],
  blocks: [],
  ancestors: [],
  labels: [],
  labelIds: [],
  workMode: "standard",
} as unknown as Issue;

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  listCompanies: vi.fn(),
  listAgents: vi.fn(),
  getChat: vi.fn(),
  apiGet: vi.fn(),
  getExperimental: vi.fn(),
  getHealth: vi.fn(),
  getWorkspacePreferences: vi.fn(),
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: () => mocks.getSession(),
  },
}));

vi.mock("@/api/companies", () => ({
  companiesApi: {
    list: () => mocks.listCompanies(),
    detachInflightList: vi.fn(),
    detachInflightDirectory: vi.fn(),
    directory: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (companyId: string, opts?: unknown) => mocks.listAgents(companyId, opts),
    get: vi.fn().mockReturnValue(new Promise(() => {})),
  },
}));

vi.mock("@/api/agentChats", () => ({
  agentChatsApi: {
    get: (companyId: string, ref: string) => mocks.getChat(companyId, ref),
    list: vi.fn().mockReturnValue(new Promise(() => {})),
    ensure: vi.fn(),
    greet: vi.fn(),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: {
    get: () => mocks.getHealth(),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: () => mocks.getExperimental(),
    getGeneral: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("@/api/workspacePreferences", () => ({
  workspacePreferencesApi: {
    get: () => mocks.getWorkspacePreferences(),
    update: vi.fn(),
  },
}));

vi.mock("@/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/api/client")>("@/api/client");
  return {
    ...actual,
    api: {
      ...actual.api,
      get: (path: string, opts?: unknown) => mocks.apiGet(path, opts),
    },
  };
});

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
    isMobile: false,
  }),
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef<
    { focus: () => void; setMarkdown: (value: string) => void },
    { value: string; onChange: (value: string) => void; placeholder?: string }
  >(function MockMarkdownEditor({ value, onChange, placeholder }, ref) {
    useImperativeHandle(ref, () => ({
      focus: () => {},
      setMarkdown: (next: string) => onChange(next),
    }));
    return (
      <textarea
        data-testid="chat-composer-input"
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }),
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => <div>{children}</div>,
}));

function buildEarlyPayload(): EarlyAgentChatBootstrapPayload {
  return {
    companyId: COMPANY_ID,
    userId: USER_ID,
    agentRef: "builder",
    agent: AGENT,
    chat: CHAT_ISSUE,
    bootstrap: {
      ref: CHAT_ID,
      issue: CHAT_ISSUE,
      recentComments: {
        comments: [
          {
            id: COMMENT_ID,
            companyId: COMPANY_ID,
            issueId: CHAT_ID,
            authorType: "agent",
            authorAgentId: AGENT.id,
            authorUserId: null,
            body: "Ready to review your release checklist.",
            presentation: null,
            metadata: null,
            createdAt: new Date("2026-08-01T10:01:00Z"),
            updatedAt: new Date("2026-08-01T10:01:00Z"),
          },
        ] as never,
        hasMore: false,
        oldestCommentId: COMMENT_ID,
        latestCommentId: COMMENT_ID,
      },
      commentInputFacts: [],
      recentActivity: [],
      recentRuns: [],
      interactions: [],
      attachments: [],
      liveRuns: [],
      activeRun: null,
    },
  };
}

async function flushAnimationFrames(count = 5) {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    });
  }
}

function renderWithProviders(
  root: Root,
  client: QueryClient,
  children: ReactNode,
  initialPath = "/ACME/chats/builder",
) {
  return act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <MemoryRouter initialEntries={[{ pathname: initialPath, key: "default" }]}>
            <CompanyProvider>
              <ToastProvider>
                <CompanyLiveConnectionContext.Provider value={COMPANY_ID}>
                  <TooltipProvider>
                    <BreadcrumbProvider companyName={null}>
                      <PanelProvider>
                        <PluginLauncherProvider>
                          <DialogProvider>
                            {children}
                          </DialogProvider>
                        </PluginLauncherProvider>
                      </PanelProvider>
                    </BreadcrumbProvider>
                  </TooltipProvider>
                </CompanyLiveConnectionContext.Provider>
              </ToastProvider>
            </CompanyProvider>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
}

describe("AgentChat hard-load reveal gates", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    resetIssueChatBootstrapsForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];

    mocks.getSession.mockReturnValue(new Promise(() => {}));
    mocks.listCompanies.mockReturnValue(new Promise(() => {}));
    mocks.listAgents.mockReturnValue(new Promise(() => {}));
    mocks.getChat.mockReturnValue(new Promise(() => {}));
    mocks.getExperimental.mockReturnValue(new Promise(() => {}));
    mocks.getHealth.mockReturnValue(new Promise(() => {}));
    mocks.getWorkspacePreferences.mockReturnValue(new Promise(() => {}));
    // All secondary/overlay endpoints stay pending indefinitely.
    mocks.apiGet.mockReturnValue(new Promise(() => {}));

    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    if (!window.matchMedia) {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetIssueChatBootstrapsForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
    vi.clearAllMocks();
  });

  it("reveals conversation messages and composer immediately on hard load once early bootstrap resolves, even while companies, agents, session, and coordinator overlays are pending", async () => {
    const payload = buildEarlyPayload();
    let resolveEarly!: (value: EarlyAgentChatBootstrapPayload | null) => void;
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>((resolve) => {
        resolveEarly = resolve;
      }),
    };
    adoptHardLoadChatBootstrap(client);

    await renderWithProviders(
      root,
      client,
      <main id="main-content">
        <RouteErrorBoundary>
          <Routes>
            <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
          </Routes>
        </RouteErrorBoundary>
      </main>,
    );

    await act(async () => {
      resolveEarly(payload);
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushAnimationFrames(6);

    const main = container.querySelector("main")!;
    expect(main.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    const content = main.querySelector('[data-testid="task-chat-history-content"]');
    expect(content).not.toBeNull();
    expect(content?.className).not.toContain("invisible");
    expect(main.textContent).toContain("Ready to review your release checklist.");
    expect(main.querySelector('[data-testid="task-chat-composer-input"] textarea')).not.toBeNull();
  });

  it("reveals conversation messages and composer on hard load even when session is settled and coordinator overlay endpoints stay pending", async () => {
    const payload = buildEarlyPayload();
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "sess-1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.workspacePreferences.mine(USER_ID), {
      userId: USER_ID,
      coordinatorWorkspaceEnabled: true,
    });

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };
    adoptHardLoadChatBootstrap(client);

    await renderWithProviders(
      root,
      client,
      <main id="main-content">
        <RouteErrorBoundary>
          <Routes>
            <Route path="/:companyPrefix/chats/:agentRef" element={<AgentChat />} />
          </Routes>
        </RouteErrorBoundary>
      </main>,
    );
    await flushAnimationFrames(6);

    const main = container.querySelector("main")!;
    expect(main.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    expect(main.textContent).toContain("Ready to review your release checklist.");
    expect(main.querySelector('[data-testid="task-chat-composer-input"] textarea')).not.toBeNull();
  });

  it("reveals the chat visibly through CloudAccessGate and ShellConfigurationGate when streamlined UI is enabled, even while session and workspace preferences are pending", async () => {
    const payload = buildEarlyPayload();
    mocks.getHealth.mockResolvedValue({
      status: "ok",
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      bootstrapStatus: "ready",
    });
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };
    adoptHardLoadChatBootstrap(client);

    await renderWithProviders(
      root,
      client,
      <Routes>
        <Route element={<CloudAccessGate />}>
          <Route element={<ShellConfigurationGate loaded={false} allowPendingTaskDetail allowPendingAgentChatReveal />}>
            <Route
              path="/:companyPrefix/chats/:agentRef"
              element={
                <main id="main-content">
                  <RouteErrorBoundary>
                    <AgentChat />
                  </RouteErrorBoundary>
                </main>
              }
            />
          </Route>
        </Route>
      </Routes>,
    );
    await flushAnimationFrames(6);

    expect(container.querySelector('[data-testid="shell-configuration-loading"]')).toBeNull();
    const outlet = container.querySelector<HTMLElement>('[data-testid="shell-prepared-outlet"]');
    expect(outlet).not.toBeNull();
    expect(outlet?.hidden).toBe(false);
    expect(outlet?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    expect(container.textContent).toContain("Ready to review your release checklist.");
    expect(container.querySelector('[data-testid="task-chat-composer-input"] textarea')).not.toBeNull();
  });

  it("keeps the outlet prepared-but-hidden in ShellConfigurationGate on /:companyPrefix/chats/:agentRef when classic streamlined UI is disabled", async () => {
    await renderWithProviders(
      root,
      client,
      <Routes>
        <Route element={<ShellConfigurationGate loaded={false} allowPendingTaskDetail allowPendingAgentChatReveal={false} />}>
          <Route path="/:companyPrefix/chats/:agentRef" element={<div data-testid="prepared-chat-route">Chat ready</div>} />
        </Route>
      </Routes>,
    );

    expect(container.querySelector('[data-testid="shell-configuration-loading"]')).not.toBeNull();
    const outlet = container.querySelector<HTMLElement>('[data-testid="shell-prepared-outlet"]');
    expect(outlet).not.toBeNull();
    expect(outlet?.hidden).toBe(true);
    expect(container.querySelector('[data-testid="prepared-chat-route"]')?.textContent).toBe("Chat ready");
  });

  it("preloads only the AgentChat chunk for /:companyPrefix/chats/:agentRef routes", () => {
    const loadInbox = vi.fn().mockResolvedValue(undefined);
    const loadIssues = vi.fn().mockResolvedValue(undefined);
    const loadAgentChat = vi.fn().mockResolvedValue(undefined);

    preloadRouteChunkForPathname("/ACME/chats/builder", { loadInbox, loadIssues, loadAgentChat });
    expect(loadAgentChat).toHaveBeenCalledTimes(1);
    expect(loadInbox).not.toHaveBeenCalled();
    expect(loadIssues).not.toHaveBeenCalled();

    loadAgentChat.mockClear();
    preloadRouteChunkForPathname("/ACME/chats", { loadInbox, loadIssues, loadAgentChat });
    expect(loadAgentChat).not.toHaveBeenCalled();
  });
});
