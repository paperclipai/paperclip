// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Company, Issue } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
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
import {
  resolveShellSelectionLoaded,
  ShellConfigurationGate,
} from "@/components/ShellConfigurationGate";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useStreamlinedUiEnabled } from "@/hooks/useStreamlinedUiEnabled";
import { EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL } from "@/lib/issue-detail-preload-events";
import {
  adoptHardLoadChatBootstrap,
  resetIssueChatBootstrapsForTest,
  type EarlyAgentChatBootstrapPayload,
} from "@/lib/issue-chat-bootstrap";
import { seedIssueChatBootstrap, type IssueChatBootstrapEntry } from "@/lib/issueChatBootstrapCache";
import {
  persistedQueryScope,
  QUERY_CACHE_ACTIVE,
  QUERY_CACHE_PREFIX,
  startPersistedQueryCache,
} from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";
import { __liveUpdatesTestUtils } from "@/context/LiveUpdatesProvider";
import { AgentChat } from "./AgentChat";

const { CompanyLiveConnectionContext } = __liveUpdatesTestUtils;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BUILD_ID = "build-warm-instant-1";
const COMPANY_ID = "company-warm-1";
const USER_ID = "user-warm-1";
const OTHER_USER_ID = "user-warm-other";
const CHAT_ID = "66666666-6666-4666-8666-666666666666";
const COMMENT_ID = "77777777-7777-4777-8777-777777777777";

class MemoryStorage {
  values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  hasPersistedCacheRecords() {
    return [...this.values.keys()].some(
      (key) => key.startsWith(QUERY_CACHE_PREFIX) && key !== QUERY_CACHE_ACTIVE,
    );
  }
}

const COMPANY: Company = {
  id: COMPANY_ID,
  name: "Acme Corp",
  description: null,
  status: "active",
  issuePrefix: "ACME",
  issueCounter: 10,
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  requireBoardApprovalForNewAgents: false,
  brandColor: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
} as unknown as Company;

const AGENT: Agent = {
  id: "agent-warm-1",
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
  getBoardAccess: vi.fn(),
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

vi.mock("@/api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: () => mocks.getBoardAccess(),
    claimBootstrapAdmin: vi.fn(),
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

function buildBootstrapEntry(createdByRunId?: string) {
  return {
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
          createdByRunId,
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
  };
}

function seedPersistedSnapshot(
  storage: MemoryStorage,
  options: { includeBoardAccess?: boolean; includeHealth?: boolean; includeChat?: boolean; bootstrap?: IssueChatBootstrapEntry } = {},
) {
  const { includeBoardAccess = true, includeHealth = true, includeChat = true } = options;
  const seedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const now = Date.now();
  const handle = startPersistedQueryCache(seedClient, {
    storage,
    buildId: BUILD_ID,
    eventTarget: null,
    debounceMs: 100_000,
  });

  if (includeHealth) {
    seedClient.setQueryData(
      queryKeys.health,
      {
        status: "ok",
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bootstrapStatus: "ready",
      },
      { updatedAt: now },
    );
  }
  seedClient.setQueryData(
    queryKeys.auth.session,
    {
      session: { id: "sess-warm-1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
    },
    { updatedAt: now },
  );
  seedClient.setQueryData(
    queryKeys.companies.list(USER_ID),
    { companies: [COMPANY], unauthorized: false },
    { updatedAt: now },
  );
  if (includeBoardAccess) {
    seedClient.setQueryData(
      [...queryKeys.access.currentBoardAccess, USER_ID],
      {
        userId: USER_ID,
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
      },
      { updatedAt: now },
    );
  }
  seedClient.setQueryData(
    queryKeys.instance.experimentalSettings,
    { enableStreamlinedUi: true },
    { updatedAt: now },
  );
  seedClient.setQueryData(
    queryKeys.workspacePreferences.mine(USER_ID),
    { userId: USER_ID, coordinatorWorkspaceEnabled: true },
    { updatedAt: now },
  );
  seedClient.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT], { updatedAt: now });
  if (includeChat) {
    seedClient.setQueryData(
      queryKeys.agentChats.detail(COMPANY_ID, USER_ID, AGENT.id),
      options.bootstrap?.issue ?? CHAT_ISSUE,
      { updatedAt: now },
    );
    if (options.bootstrap) seedClient.setQueryData(queryKeys.issues.detail(CHAT_ID), options.bootstrap.issue);
    seedIssueChatBootstrap(seedClient, options.bootstrap ?? buildBootstrapEntry(), {
      companyId: COMPANY_ID,
      requestedAt: now,
    });
  }

  handle.flush();
  handle.dispose();
  seedClient.clear();
}

function AppShellUnderTest() {
  const { enabled: classicStreamlinedUiEnabled, loaded: classicStreamlinedUiLoaded } =
    useStreamlinedUiEnabled();
  const { enabled: coordinatorWorkspaceEnabled, loaded: coordinatorWorkspaceLoaded } =
    useCoordinatorWorkspaceEnabled();
  const shellSelectionLoaded = resolveShellSelectionLoaded({
    classicStreamlinedUiLoaded,
    coordinatorWorkspaceLoaded,
    coordinatorWorkspaceEnabled,
  });

  return (
    <Routes>
      <Route path="/auth" element={<div data-testid="auth-redirect-page">Sign in required</div>} />
      <Route element={<CloudAccessGate />}>
        <Route
          element={
            <ShellConfigurationGate
              loaded={shellSelectionLoaded}
              allowPendingTaskDetail={classicStreamlinedUiLoaded && !coordinatorWorkspaceLoaded}
              allowPendingAgentChatReveal={classicStreamlinedUiLoaded && classicStreamlinedUiEnabled}
            />
          }
        >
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
    </Routes>
  );
}

async function flushFrames(count = 6) {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    });
  }
}

function renderApp(
  root: Root,
  client: QueryClient,
  initialPath = "/ACME/chats/builder",
  companyName: string | null = null,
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
                    <BreadcrumbProvider companyName={companyName}>
                      <PanelProvider>
                        <PluginLauncherProvider>
                          <DialogProvider>
                            <AppShellUnderTest />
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

describe("AgentChat warm persisted-cache instant paint and fail-closed security", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let cacheHandle: { flush: () => void; clear: () => void; dispose: () => void } | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    cacheHandle = null;
    resetIssueChatBootstrapsForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];

    mocks.getSession.mockReturnValue(new Promise(() => {}));
    mocks.getBoardAccess.mockReturnValue(new Promise(() => {}));
    mocks.listCompanies.mockReturnValue(new Promise(() => {}));
    mocks.listAgents.mockReturnValue(new Promise(() => {}));
    mocks.getChat.mockReturnValue(new Promise(() => {}));
    mocks.getExperimental.mockReturnValue(new Promise(() => {}));
    mocks.getHealth.mockReturnValue(new Promise(() => {}));
    mocks.getWorkspacePreferences.mockReturnValue(new Promise(() => {}));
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
    cacheHandle?.dispose();
    client.clear();
    container.remove();
    resetIssueChatBootstrapsForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
    vi.clearAllMocks();
  });

  it("renders conversation messages and composer immediately on warm reload while /api/health, /api/auth/get-session, and /by-prefix/.../bootstrap are all still pending", async () => {
    const storage = new MemoryStorage();
    seedPersistedSnapshot(storage);

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>(() => {}),
    };
    adoptHardLoadChatBootstrap(client);

    await renderApp(root, client);
    await flushFrames(6);

    expect(container.querySelector('[data-testid="shell-configuration-loading"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    expect(container.textContent).toContain("Ready to review your release checklist.");
    expect(container.querySelector('[data-testid="task-chat-composer-input"] textarea')).not.toBeNull();
    // Background revalidation shares the in-flight early agent-chat bootstrap rather than firing a duplicate GET /chats/:agentId.
    expect(mocks.getChat).not.toHaveBeenCalled();
  });

  it.each(["reply", "interruption"])("paints a saved %s without restoring Stop until fresh run presence arrives", async (source) => {
    const storage = new MemoryStorage();
    const run = {
      id: "33333333-3333-4333-8333-333333333333", status: "running", invocationSource: "assignment",
      triggerDetail: null, agentId: AGENT.id, agentName: AGENT.name, adapterType: "paperclip_runner", runtimeMode: "native" as const,
      startedAt: "2026-08-01T10:00:00Z", createdAt: "2026-08-01T10:00:00Z", finishedAt: null,
    };
    const entry = buildBootstrapEntry(source === "reply" ? run.id : undefined);
    const issue: Issue = source === "reply" ? CHAT_ISSUE : {
      ...CHAT_ISSUE,
      interruption: {
        state: "working", observedRunId: run.id, observedRunStatus: run.status, sourceRunIds: [run.id],
        intentId: null, responsibility: "system", nextRetryAt: null, canRetry: false, userAction: null,
      },
    };
    mocks.getBoardAccess.mockResolvedValue({ userId: USER_ID, isInstanceAdmin: false, companyIds: [COMPANY_ID] });
    mocks.apiGet.mockImplementation((path: string) => {
      if (path.includes("/events?")) {
        const runId = path.split("/")[2];
        return Promise.resolve([{
          id: "event-1", runId, companyId: COMPANY_ID, seq: 1, eventType: "item.completed", createdAt: run.startedAt,
          payload: { prpEvent: {
            schema: "paperclip.prp.event.v1", schemaVersion: 1, eventType: "item.completed", runId,
            emittedAt: run.startedAt, itemId: "item-1", payload: { kind: "agentMessage", text: "Ready to review your release checklist." },
          } },
        }]);
      }
      return new Promise(() => {});
    });
    const history = { ...run, runId: run.id, usageJson: null, resultJson: null };
    seedPersistedSnapshot(storage, {
      bootstrap: { ...entry, issue, activeRun: run, liveRuns: [run], recentRuns: [history] },
    });
    cacheHandle = startPersistedQueryCache(client, { storage, buildId: BUILD_ID, eventTarget: null });
    let resolveEarly!: (payload: EarlyAgentChatBootstrapPayload) => void;
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME", agentRef: "builder", startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload>((resolve) => { resolveEarly = resolve; }),
    };
    adoptHardLoadChatBootstrap(client);
    await renderApp(root, client);
    await flushFrames(9);
    const stop = () => container.querySelector('[data-testid="task-chat-composer-stop"]');
    expect(container.textContent).toContain("Ready to review your release checklist.");
    expect(stop()).toBeNull();
    expect(container.textContent).not.toContain("Working");

    const next = { ...run, id: "44444444-4444-4444-8444-444444444444" };
    await act(async () => resolveEarly({
      companyId: COMPANY_ID, userId: USER_ID, agentRef: "builder", agent: AGENT, chat: CHAT_ISSUE,
      bootstrap: { ...entry, activeRun: next, liveRuns: [next], recentRuns: [{ ...history, status: "succeeded" }] },
    }));
    await flushFrames(6);
    expect(stop()).not.toBeNull();
    expect(client.getQueryData(queryKeys.issues.liveRuns(CHAT_ID))).toEqual([next]);
  });

  it("also paints immediately on warm reload when board-access was not yet cached, while health, session, board-access, and early bootstrap remain pending", async () => {
    const storage = new MemoryStorage();
    seedPersistedSnapshot(storage, { includeBoardAccess: false });

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>(() => {}),
    };
    adoptHardLoadChatBootstrap(client);

    await renderApp(root, client);
    await flushFrames(6);

    expect(container.textContent).toContain("Ready to review your release checklist.");
    expect(container.querySelector('[data-testid="task-chat-composer-input"] textarea')).not.toBeNull();
  });

  it("fails closed immediately and clears persisted cache when /api/auth/get-session returns null (unauthenticated)", async () => {
    const storage = new MemoryStorage();
    seedPersistedSnapshot(storage);

    let resolveSession!: (value: unknown) => void;
    mocks.getSession.mockReturnValue(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });

    await renderApp(root, client);
    await flushFrames(4);
    expect(container.textContent).toContain("Ready to review your release checklist.");

    await act(async () => {
      resolveSession(null);
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushFrames(4);

    expect(container.textContent).not.toContain("Ready to review your release checklist.");
    expect(container.querySelector('[data-testid="auth-redirect-page"]')).not.toBeNull();
    expect(storage.hasPersistedCacheRecords()).toBe(false);
    expect(storage.getItem(QUERY_CACHE_ACTIVE)).toBeNull();
  });

  it("fails closed immediately and clears persisted cache when /by-prefix/.../bootstrap returns a different userId", async () => {
    const storage = new MemoryStorage();
    seedPersistedSnapshot(storage);

    let resolveEarly!: (value: EarlyAgentChatBootstrapPayload | null) => void;
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>((resolve) => {
        resolveEarly = resolve;
      }),
    };

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });
    adoptHardLoadChatBootstrap(client);

    await renderApp(root, client);
    await flushFrames(4);
    expect(container.textContent).toContain("Ready to review your release checklist.");

    await act(async () => {
      resolveEarly({
        companyId: COMPANY_ID,
        userId: OTHER_USER_ID,
        agentRef: "builder",
        agent: AGENT,
        chat: { ...CHAT_ISSUE, conversationUserId: OTHER_USER_ID },
        bootstrap: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushFrames(4);

    expect(container.textContent).not.toContain("Ready to review your release checklist.");
    expect(container.querySelector('[data-testid="auth-redirect-page"]')).not.toBeNull();
    expect(storage.hasPersistedCacheRecords()).toBe(false);
    expect(storage.getItem(QUERY_CACHE_ACTIVE)).toBeNull();
  });

  it("fails closed immediately and clears persisted cache when /by-prefix/.../bootstrap resolves with an inline 401/403 refusal marker", async () => {
    for (const status of [401, 403] as const) {
      const storage = new MemoryStorage();
      seedPersistedSnapshot(storage);

      let resolveEarly!: (value: unknown) => void;
      (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
        prefix: "ACME",
        agentRef: "builder",
        startedAt: Date.now(),
        promise: new Promise((resolve) => {
          resolveEarly = resolve;
        }),
      };

      const testClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const testHandle = startPersistedQueryCache(testClient, {
        storage,
        buildId: BUILD_ID,
        eventTarget: null,
        debounceMs: 100_000,
      });
      adoptHardLoadChatBootstrap(testClient);

      await renderApp(root, testClient);
      await flushFrames(4);
      expect(container.textContent).toContain("Ready to review your release checklist.");

      await act(async () => {
        resolveEarly({ __earlyBootstrapHttpStatus: status });
        await Promise.resolve();
        await Promise.resolve();
      });
      await flushFrames(4);

      expect(container.textContent).not.toContain("Ready to review your release checklist.");
      expect(container.querySelector('[data-testid="auth-redirect-page"]')).not.toBeNull();
      expect(storage.hasPersistedCacheRecords()).toBe(false);
      expect(storage.getItem(QUERY_CACHE_ACTIVE)).toBeNull();

      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      testHandle.dispose();
      testClient.clear();
      resetIssueChatBootstrapsForTest();
    }
  });

  it("removes a previously saved agent-chat detail from storage when a newer live read returns null", async () => {
    const storage = new MemoryStorage();
    const detailKey = queryKeys.agentChats.detail(COMPANY_ID, USER_ID, AGENT.id);
    seedPersistedSnapshot(storage);

    // Reload #1: restores saved chat, verifies live session, then live chat read returns null (deleted).
    const secondClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const secondHandle = startPersistedQueryCache(secondClient, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });
    expect(secondClient.getQueryData(detailKey)).toMatchObject({ id: CHAT_ID });

    await secondClient.fetchQuery({
      queryKey: queryKeys.auth.session,
      queryFn: async () => ({
        session: { id: "sess-warm-2", userId: USER_ID },
        user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      }),
    });
    secondClient.setQueryData(detailKey, null, { updatedAt: Date.now() + 1_000 });
    secondHandle.flush();
    secondHandle.dispose();
    secondClient.clear();

    // Reload #2: deleted chat must NOT reappear from persisted storage.
    const thirdClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const thirdHandle = startPersistedQueryCache(thirdClient, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });
    expect(thirdClient.getQueryData(detailKey)).toBeUndefined();
    thirdHandle.dispose();
    thirdClient.clear();
  });

  it("fails closed immediately and clears persisted cache when /by-prefix/.../bootstrap rejects with 401", async () => {
    const storage = new MemoryStorage();
    seedPersistedSnapshot(storage);

    let rejectEarly!: (error: unknown) => void;
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>((_resolve, reject) => {
        rejectEarly = reject;
      }),
    };

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });
    adoptHardLoadChatBootstrap(client);

    await renderApp(root, client);
    await flushFrames(4);
    expect(container.textContent).toContain("Ready to review your release checklist.");

    await act(async () => {
      rejectEarly(new ApiError("Unauthorized", 401, null));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushFrames(4);

    expect(container.textContent).not.toContain("Ready to review your release checklist.");
    expect(container.querySelector('[data-testid="auth-redirect-page"]')).not.toBeNull();
    expect(storage.hasPersistedCacheRecords()).toBe(false);
    expect(storage.getItem(QUERY_CACHE_ACTIVE)).toBeNull();
  });

  it("fails closed immediately and clears previous user's persisted cache when /api/auth/get-session returns a different userId", async () => {
    const storage = new MemoryStorage();
    seedPersistedSnapshot(storage);

    let resolveSession!: (value: unknown) => void;
    mocks.getSession.mockReturnValue(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });

    await renderApp(root, client);
    await flushFrames(4);
    expect(container.textContent).toContain("Ready to review your release checklist.");

    await act(async () => {
      resolveSession({
        session: { id: "sess-other", userId: OTHER_USER_ID },
        user: { id: OTHER_USER_ID, email: "other@example.test", name: "Other", image: null },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushFrames(4);

    expect(container.textContent).not.toContain("Ready to review your release checklist.");
    expect(storage.hasPersistedCacheRecords()).toBe(false);
    expect(storage.getItem(QUERY_CACHE_ACTIVE)).toBeNull();
  });

  it("scopes persisted agent-chat detail strictly to matching userId, companyId, and agentId", () => {
    const key = queryKeys.agentChats.detail(COMPANY_ID, USER_ID, AGENT.id);
    expect(persistedQueryScope(key, CHAT_ISSUE, USER_ID, [COMPANY_ID])).toBe(COMPANY_ID);
    expect(persistedQueryScope(key, null, USER_ID, [COMPANY_ID])).toBeUndefined();
    expect(
      persistedQueryScope(
        queryKeys.agentChats.detail(COMPANY_ID, OTHER_USER_ID, AGENT.id),
        CHAT_ISSUE,
        USER_ID,
        [COMPANY_ID],
      ),
    ).toBeUndefined();
    expect(
      persistedQueryScope(
        key,
        { ...CHAT_ISSUE, conversationUserId: OTHER_USER_ID },
        USER_ID,
        [COMPANY_ID],
      ),
    ).toBeUndefined();
    expect(
      persistedQueryScope(
        key,
        { ...CHAT_ISSUE, conversationAgentId: "other-agent" },
        USER_ID,
        [COMPANY_ID],
      ),
    ).toBeUndefined();
    expect(persistedQueryScope(key, CHAT_ISSUE, USER_ID, ["other-company"])).toBeUndefined();
  });

  it("keeps fresh/logged-out users with no persisted scope strictly gated behind CloudAccessGate", async () => {
    const storage = new MemoryStorage();

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: new Promise<EarlyAgentChatBootstrapPayload | null>(() => {}),
    };
    adoptHardLoadChatBootstrap(client);

    await renderApp(root, client);
    await flushFrames(4);

    expect(container.textContent).not.toContain("Ready to review your release checklist.");
    expect(container.querySelector('[data-testid="task-chat-composer-input"]')).toBeNull();
    expect(container.querySelector("main")).toBeNull();
  });

  it("prefixes the Chat page title with the active agent name", async () => {
    const storage = new MemoryStorage();
    seedPersistedSnapshot(storage);

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });

    await renderApp(root, client, "/ACME/chats/builder", "Paperclip");
    await flushFrames(4);

    expect(document.title).toBe("Builder • Chat • Paperclip • Paperclip");
  });

  it("prefixes the Chat page title with the active agent name while the chat request is pending", async () => {
    const storage = new MemoryStorage();
    seedPersistedSnapshot(storage, { includeChat: false });

    let resolveChat!: (issue: Issue) => void;
    mocks.getChat.mockImplementation(
      () =>
        new Promise<Issue>((resolve) => {
          resolveChat = resolve;
        }),
    );

    cacheHandle = startPersistedQueryCache(client, {
      storage,
      buildId: BUILD_ID,
      eventTarget: null,
      debounceMs: 100_000,
    });

    await renderApp(root, client, "/ACME/chats/builder", "Paperclip");
    await flushFrames(4);

    expect(mocks.getChat).toHaveBeenCalled();
    expect(document.title).toBe("Builder • Chat • Paperclip • Paperclip");

    resolveChat(CHAT_ISSUE);
    await flushFrames(4);

    expect(document.title).toBe("Builder • Chat • Paperclip • Paperclip");
  });
});
