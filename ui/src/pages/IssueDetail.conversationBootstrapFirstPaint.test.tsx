// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { DialogProvider } from "@/context/DialogContext";
import { PanelProvider } from "@/context/PanelContext";
import { ThemeProvider } from "@/context/ThemeContext";
import { ToastProvider } from "@/context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { __liveUpdatesTestUtils } from "@/context/LiveUpdatesProvider";
import {
  adoptHardLoadChatBootstrap,
  resetIssueChatBootstrapsForTest,
  type EarlyAgentChatBootstrapPayload,
} from "@/lib/issue-chat-bootstrap";
import { EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL } from "@/lib/issue-detail-preload-events";
import { queryKeys } from "@/lib/queryKeys";
import { hasAgentChatPainted, resetAgentChatPaintedForTest } from "@/hooks/useChatInitialLoadSettled";
import { TaskDetailSurface } from "./IssueDetail";

const { CompanyLiveConnectionContext } = __liveUpdatesTestUtils;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-bootstrap-1";
const USER_ID = "user-bootstrap-1";
const CHAT_ID = "aaaa1111-1111-4111-8111-111111111111";
const CHAT_KEY = "ACME-301";
const COMMENT_ID = "bbbb2222-2222-4222-8222-222222222222";
const RUN_ID = "cccc3333-3333-4333-8333-333333333333";

const AGENT: Agent = {
  id: "agent-bootstrap-1",
  companyId: COMPANY_ID,
  name: "Builder",
  urlKey: "builder",
  role: "engineer",
  title: "Engineer",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "paperclip_runner",
  adapterConfig: { provider: "claude_code" },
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
  issueNumber: 301,
  identifier: CHAT_KEY,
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
  executionWorkspaceId: null,
  executionWorkspacePreference: null,
  executionWorkspaceSettings: null,
  startedAt: new Date("2026-08-01T10:00:00Z"),
  completedAt: null,
  cancelledAt: null,
  hiddenAt: null,
  project: null,
  goal: null,
  currentExecutionWorkspace: null,
  planDocument: null,
  documentSummaries: [],
  workProducts: [],
  externalChannelBinding: null,
  mentionedProjects: [],
  myLastTouchAt: null,
  lastExternalCommentAt: null,
  lastActivityAt: null,
  isUnreadForMe: false,
  workMode: "standard",
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:05:00Z"),
} as unknown as Issue;

vi.mock("@/components/MarkdownEditor", () => {
  const MarkdownEditor = forwardRef(function MockMarkdownEditor(
    { value, onChange }: { value: string; onChange: (value: string) => void },
    ref: React.ForwardedRef<{ focus: () => void; insertMarkdown?: (value: string) => void }>,
  ) {
    useImperativeHandle(ref, () => ({ focus: () => {}, insertMarkdown: () => {} }));
    return <textarea data-testid="chat-composer-input" value={value} onChange={(e) => onChange(e.target.value)} />;
  });
  return { MarkdownEditor };
});

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => <div>{children}</div>,
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
  }),
}));

vi.mock("@/context/CompanyContext", () => {
  const company = { id: "company-bootstrap-1", name: "Acme", issuePrefix: "ACME" };
  const ctx = {
    selectedCompanyId: "company-bootstrap-1",
    selectedCompany: company,
    companies: [company],
    setSelectedCompanyId: vi.fn(),
  };
  return {
    useCompany: () => ctx,
    useOptionalCompany: () => ctx,
  };
});

vi.mock("@/context/LiveUpdatesProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/context/LiveUpdatesProvider")>();
  return {
    ...actual,
    useTranscriptLiveStream: () => ({
      healthy: true,
      epoch: 1,
    }),
  };
});

vi.mock("@/context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));

vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("@/hooks/useClassicTaskInterfaceEnabled", () => ({
  useClassicTaskInterfaceEnabled: () => ({ enabled: false, loaded: true }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: true, loaded: true, userId: "user-bootstrap-1" }),
}));

vi.mock("@/plugins/slots", () => {
  const result = { slots: [], errorMessage: null, isLoading: false };
  return {
    usePluginSlots: () => result,
    PluginSlotOutlet: () => null,
    PluginSlotMount: () => null,
  };
});

vi.mock("@/plugins/launchers", () => {
  const result = { launchers: [] };
  return {
    usePluginLaunchers: () => result,
    PluginLauncherOutlet: () => null,
  };
});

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
            origin: "comment",
            body: "Bootstrapped conversation message ready on frame 0.",
            createdByRunId: RUN_ID,
            presentation: null,
            metadata: null,
            createdAt: new Date("2026-08-01T10:02:00Z"),
            updatedAt: new Date("2026-08-01T10:02:00Z"),
          },
        ] as never,
        hasMore: false,
        oldestCommentId: COMMENT_ID,
        latestCommentId: COMMENT_ID,
      },
      commentInputFacts: [],
      recentActivity: [],
      recentRuns: [
        {
          runId: RUN_ID,
          status: "succeeded",
          agentId: AGENT.id,
          adapterType: "paperclip_runner",
          runtimeMode: "native",
          invocationSource: "assignment",
          createdAt: "2026-08-01T10:01:30.000Z",
          startedAt: "2026-08-01T10:01:31.000Z",
          finishedAt: "2026-08-01T10:02:00.000Z",
          usageJson: null,
          resultJson: null,
          logBytes: 128,
        },
      ] as never,
      interactions: [],
      attachments: [],
      liveRuns: [],
      activeRun: null,
    },
  };
}

function Providers({
  client,
  children,
}: {
  client: QueryClient;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={client}>
      <CompanyLiveConnectionContext.Provider value={COMPANY_ID}>
        <ThemeProvider>
          <TooltipProvider>
            <ToastProvider>
              <DialogProvider>
                <PanelProvider>
                  <BreadcrumbProvider>
                    <MemoryRouter initialEntries={[{ pathname: "/ACME/chats/builder", key: "default" }]}>
                      {children}
                    </MemoryRouter>
                  </BreadcrumbProvider>
                </PanelProvider>
              </DialogProvider>
            </ToastProvider>
          </TooltipProvider>
        </ThemeProvider>
      </CompanyLiveConnectionContext.Provider>
    </QueryClientProvider>
  );
}

describe("TaskDetailSurface conversationMode hard-load bootstrap first paint and zero redundant refetches", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let requests: string[];
  let originalFetch: typeof globalThis.fetch;
  let originalFonts: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    resetIssueChatBootstrapsForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
    requests = [];

    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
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

    originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { status: "loading" },
    });

    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl, "http://localhost");
      const pathname = url.pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push(`${method} ${pathname}${url.search}`);
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      if (pathname === "/api/auth/get-session") {
        return json({
          session: { id: "s1", userId: USER_ID },
          user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
          sentryDsn: null,
        });
      }
      if (pathname === "/api/cli-auth/me") {
        return json({
          source: "session",
          userId: USER_ID,
          isInstanceAdmin: false,
          companyIds: [COMPANY_ID],
          memberships: [{ companyId: COMPANY_ID, status: "active", membershipRole: "owner" }],
        });
      }
      if (/^\/api\/issues\/[^/]+$/.test(pathname)) return json(CHAT_ISSUE);
      if (/^\/api\/issues\/[^/]+\/recent-comments$/.test(pathname)) {
        return json(buildEarlyPayload().bootstrap!.recentComments);
      }
      if (/^\/api\/issues\/[^/]+\/documents\/plan$/.test(pathname)) return json({ error: "Not found" }, 404);
      if (/^\/api\/issues\/[^/]+\/(chat-binding|active-run|runner-goal|context-usage)$/.test(pathname)) {
        return json(null);
      }
      if (/^\/api\/issues\/[^/]+\/tree-control\/state$/.test(pathname)) return json({ activePauseHold: null });
      if (/^\/api\/issues\/[^/]+\/queued-comments$/.test(pathname)) {
        return json({ queues: [], items: [], entries: [], revision: "rev-1" });
      }
      if (/^\/api\/issues\/[^/]+\/(chat-handoffs|decision-receipts)$/.test(pathname)) {
        return json({ items: [], nextCursor: null });
      }
      if (/^\/api\/heartbeat-runs\/[^/]+\/(log|events)$/.test(pathname)) {
        return json({ events: [], nextSeq: 0, runId: RUN_ID, status: "succeeded", content: "", nextOffset: 0 });
      }
      if (pathname === `/api/companies/${COMPANY_ID}/agents`) return json([AGENT]);
      if (pathname === `/api/companies/${COMPANY_ID}/access/user-directory`) return json({ users: [] });
      return json([]);
    }) as typeof fetch;

    // Intentionally use staleTime: 0 on the QueryClient to verify that every
    // bootstrapped chat query explicitly honors ISSUE_CHAT_BOOTSTRAP_FRESH_MS.
    client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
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
    resetIssueChatBootstrapsForTest();
    delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
    globalThis.fetch = originalFetch;
    if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
    else Reflect.deleteProperty(document, "fonts");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders Conversation messages on frame 0 with zero skeleton frames and fires zero redundant issue/comments/activity/runs refetches during the fresh bootstrap window", async () => {
    const payload = buildEarlyPayload();
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT]);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.access.currentBoardAccess, {
      source: "session",
      userId: USER_ID,
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
      memberships: [{ companyId: COMPANY_ID, status: "active", membershipRole: "owner" }],
    });

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };
    adoptHardLoadChatBootstrap(client);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    requests.length = 0;

    let observedSkeletonCommits = 0;
    const checkForSkeleton = () => {
      if (
        container.querySelector('[data-testid="task-chat-history-loading"]') !== null ||
        container.querySelector('[data-testid="task-chat-loading-frame"]') !== null
      ) {
        observedSkeletonCommits += 1;
      }
    };
    const observer = new MutationObserver(checkForSkeleton);
    observer.observe(container, { childList: true, subtree: true });

    try {
      await act(async () => {
        root.render(
          <Providers client={client}>
            <Routes>
              <Route
                path="/:companyPrefix/chats/:agentRef"
                element={
                  <TaskDetailSurface
                    conversation={{
                      agent: AGENT,
                      issue: CHAT_ISSUE,
                      userId: USER_ID,
                      ensureIssue: async () => CHAT_ISSUE,
                    }}
                  />
                }
              />
            </Routes>
          </Providers>,
        );
      });
      checkForSkeleton();

      // 1. Frame-0 render: Conversation messages visible immediately with ZERO skeleton shimmers
      // across every committed render, even on hard load (location.key === "default"),
      // while document.fonts.status === "loading", and while a settled run's transcript has not yet hydrated.
      expect(observedSkeletonCommits).toBe(0);
      expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
      expect(container.querySelector('[data-testid="task-chat-loading-frame"]')).toBeNull();
      expect(container.querySelector('[aria-label="Conversation messages"]')).not.toBeNull();
      expect(container.textContent).toContain("Bootstrapped conversation message ready on frame 0.");
      expect(container.querySelector('[data-testid="task-chat-composer-input"] textarea')).not.toBeNull();

      // Advance past post-paint settle while remaining inside the fresh bootstrap window.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      checkForSkeleton();
      expect(observedSkeletonCommits).toBe(0);

      // 2. Zero redundant requests for issue detail/core, recent-comments, activity, or runs
      // during the fresh bootstrap window.
      const redundantRequests = requests.filter((req) =>
        req.includes(`/api/issues/${CHAT_ID}?view=core`) ||
        req === `GET /api/issues/${CHAT_ID}` ||
        req === `GET /api/issues/${CHAT_KEY}` ||
        req.includes(`/api/issues/${CHAT_ID}/recent-comments`) ||
        req.includes(`/api/issues/${CHAT_ID}/activity`) ||
        req.includes(`/api/issues/${CHAT_ID}/runs`),
      );
      expect(redundantRequests).toEqual([]);
    } finally {
      observer.disconnect();
    }
  });

  it("still fetches full issue detail after first paint for blocked bootstrapped conversations so recovery controls are never hidden", async () => {
    const blockedIssue: Issue = {
      ...CHAT_ISSUE,
      status: "blocked",
    };
    const payload: EarlyAgentChatBootstrapPayload = {
      ...buildEarlyPayload(),
      chat: blockedIssue,
      bootstrap: {
        ...buildEarlyPayload().bootstrap!,
        issue: blockedIssue,
      },
    };
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT]);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.access.currentBoardAccess, {
      source: "session",
      userId: USER_ID,
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
      memberships: [{ companyId: COMPANY_ID, status: "active", membershipRole: "owner" }],
    });

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };
    adoptHardLoadChatBootstrap(client);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    requests.length = 0;

    await act(async () => {
      root.render(
        <Providers client={client}>
          <Routes>
            <Route
              path="/:companyPrefix/chats/:agentRef"
              element={
                <TaskDetailSurface
                  conversation={{
                    agent: AGENT,
                    issue: blockedIssue,
                    userId: USER_ID,
                    ensureIssue: async () => blockedIssue,
                  }}
                />
              }
            />
          </Routes>
        </Providers>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(requests.filter((req) => req === `GET /api/issues/${CHAT_ID}`)).toHaveLength(1);
  });

  it("defers full GET /api/issues/:id past first paint until conversationSecondaryReady for a non-blocked conversation with a historical failed run, with zero chat-bootstrap", async () => {
    const basePayload = buildEarlyPayload();
    const historicalFailedRun = {
      ...basePayload.bootstrap!.recentRuns![0]!,
      runId: "dddd4444-4444-4444-8444-444444444444",
      status: "failed",
      errorCode: "provider_timeout",
      finishedAt: "2026-08-01T10:02:00Z",
    };
    const payload: EarlyAgentChatBootstrapPayload = {
      ...basePayload,
      bootstrap: {
        ...basePayload.bootstrap!,
        recentRuns: [historicalFailedRun, ...basePayload.bootstrap!.recentRuns!],
      },
    };
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT]);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: USER_ID },
      user: { id: USER_ID, email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.access.currentBoardAccess, {
      source: "session",
      userId: USER_ID,
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
      memberships: [{ companyId: COMPANY_ID, status: "active", membershipRole: "owner" }],
    });

    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "ACME",
      agentRef: "builder",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };
    adoptHardLoadChatBootstrap(client);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    requests.length = 0;

    // Hold a background query in flight so conversationSecondaryReady waits for settle
    // even after contentPaintedAt fires.
    let finishHold!: () => void;
    void client
      .fetchQuery({
        queryKey: ["test-hold-secondary-settle"],
        queryFn: () => new Promise<string>((resolve) => { finishHold = () => resolve("ok"); }),
      })
      .catch(() => {});

    await act(async () => {
      root.render(
        <Providers client={client}>
          <Routes>
            <Route
              path="/:companyPrefix/chats/:agentRef"
              element={
                <TaskDetailSurface
                  conversation={{
                    agent: AGENT,
                    issue: CHAT_ISSUE,
                    userId: USER_ID,
                    ensureIssue: async () => CHAT_ISSUE,
                  }}
                />
              }
            />
          </Routes>
        </Providers>,
      );
    });

    // Conversation messages are visible immediately on frame 0; paint signal waits for two-frame paint boundary.
    expect(container.querySelector('[aria-label="Conversation messages"]')).not.toBeNull();
    expect(hasAgentChatPainted()).toBe(false);

    // Advance past two animation frames (contentPaintedAt & agentChatPainted fire -> postPaintReady = true),
    // while conversationSecondaryReady is still waiting for settle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(hasAgentChatPainted()).toBe(true);

    // Zero GET /api/issues/:id and zero chat-bootstrap before conversationSecondaryReady settles!
    expect(requests.filter((req) => req === `GET /api/issues/${CHAT_ID}`)).toEqual([]);
    expect(requests.filter((req) => req.includes("/issues/chat-bootstrap"))).toEqual([]);

    // Once the page settles (conversationSecondaryReady flips true), full detail hydrates cleanly.
    await act(async () => {
      finishHold();
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(requests.filter((req) => req === `GET /api/issues/${CHAT_ID}`)).toHaveLength(1);
    expect(requests.filter((req) => req.includes("/issues/chat-bootstrap"))).toEqual([]);
  });
});
