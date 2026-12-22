// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { DialogProvider } from "../context/DialogContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { resetIssueChatBootstrapsForTest } from "@/lib/issue-chat-bootstrap";
import { seedIssueChatBootstrap } from "@/lib/issueChatBootstrapCache";
import { __liveUpdatesTestUtils } from "../context/LiveUpdatesProvider";
import { IssueDetail, TaskDetailSurface } from "./IssueDetail";

const { CompanyLiveConnectionContext } = __liveUpdatesTestUtils;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const ISSUE_UUID = "11111111-1111-4111-8111-111111111111";
const ISSUE_KEY = "ACME-42";

const AGENT: Agent = {
  id: "agent-1",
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

const BASE_ISSUE: Issue = {
  id: ISSUE_UUID,
  companyId: COMPANY_ID,
  projectId: null,
  projectWorkspaceId: null,
  goalId: null,
  parentId: null,
  title: "Optimize agent chat secondary request wave",
  description: "Defer secondary per-issue queries until after post-paint settle.",
  status: "done",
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
  createdByUserId: "user-1",
  issueNumber: 42,
  identifier: ISSUE_KEY,
  originKind: "manual",
  originId: null,
  originRunId: null,
  requestDepth: 0,
  billingCode: null,
  assigneeAdapterOverrides: null,
  executionPolicy: null,
  executionState: null,
  executionWorkspaceId: null,
  executionWorkspacePreference: null,
  executionWorkspaceSettings: null,
  startedAt: new Date("2026-08-01T10:00:00Z"),
  completedAt: new Date("2026-08-01T10:05:00Z"),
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
};

const liveState = vi.hoisted(() => ({
  connected: true,
  issue: null as Issue | null,
  issuesByRef: new Map<string, Issue>(),
  liveRuns: [] as Array<Record<string, unknown>>,
  recentRuns: [] as Array<Record<string, unknown>>,
  pluginSlots: [] as Array<Record<string, unknown>>,
}));

vi.mock("../components/MarkdownEditor", () => {
  const MarkdownEditor = forwardRef(function MockMarkdownEditor(
    { value, onChange }: { value: string; onChange: (value: string) => void },
    ref: React.ForwardedRef<{ focus: () => void; insertMarkdown?: (value: string) => void }>,
  ) {
    useImperativeHandle(ref, () => ({ focus: () => {}, insertMarkdown: () => {} }));
    return <textarea value={value} onChange={(e) => onChange(e.target.value)} />;
  });
  return { MarkdownEditor };
});

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
  }),
}));

vi.mock("../context/CompanyContext", () => {
  const company = { id: "company-1", name: "Acme", issuePrefix: "ACME" };
  const ctx = {
    selectedCompanyId: "company-1",
    selectedCompany: company,
    companies: [company],
    setSelectedCompanyId: vi.fn(),
  };
  return {
    useCompany: () => ctx,
    useOptionalCompany: () => ctx,
  };
});

vi.mock("../context/LiveUpdatesProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../context/LiveUpdatesProvider")>();
  return {
    ...actual,
    useTranscriptLiveStream: () => ({
      healthy: liveState.connected,
      epoch: 1,
    }),
  };
});

vi.mock("../context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("../hooks/useClassicTaskInterfaceEnabled", () => ({
  useClassicTaskInterfaceEnabled: () => ({ enabled: false, loaded: true }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: true, loaded: true, userId: "user-1" }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: liveState.pluginSlots, errorMessage: null, isLoading: false }),
  PluginSlotOutlet: () => null,
  PluginSlotMount: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  usePluginLaunchers: () => ({ launchers: [] }),
  PluginLauncherOutlet: () => null,
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({ to, children, ...props }: { to: string; children: ReactNode } & React.ComponentProps<"a">) => (
      <a href={to} {...props}>{children}</a>
    ),
  };
});

function Providers({
  client,
  initialEntry,
  children,
}: {
  client: QueryClient;
  initialEntry: string | { pathname: string; state?: unknown };
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={client}>
      <CompanyLiveConnectionContext.Provider value={liveState.connected ? COMPANY_ID : null}>
        <ThemeProvider>
          <TooltipProvider>
            <ToastProvider>
              <DialogProvider>
                <PanelProvider>
                  <BreadcrumbProvider>
                    <MemoryRouter initialEntries={[initialEntry]}>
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

describe("IssueDetail conversationMode secondary query gating and post-paint deferral", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let requests: string[];
  let originalFetch: typeof globalThis.fetch;

  function seedBootstrap(
    ref: string,
    issue: Issue,
    overrides: Partial<Parameters<typeof seedIssueChatBootstrap>[1]> = {},
  ) {
    seedIssueChatBootstrap(
      client,
      {
        ref,
        issue,
        recentComments: { comments: [], hasMore: false, oldestCommentId: null, latestCommentId: null },
        commentInputFacts: [],
        recentActivity: [],
        recentRuns: [],
        interactions: [],
        attachments: [],
        liveRuns: [],
        activeRun: null,
        ...overrides,
      },
      { companyId: COMPANY_ID, requestedAt: Date.now() },
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetIssueChatBootstrapsForTest();
    window.localStorage.clear();
    window.sessionStorage.clear();
    requests = [];
    liveState.connected = true;
    liveState.issue = { ...BASE_ISSUE };
    liveState.issuesByRef = new Map();
    liveState.liveRuns = [];
    liveState.recentRuns = [];
    liveState.pluginSlots = [
      {
        pluginId: "plugin-1",
        pluginKey: "acme.panel",
        pluginDisplayName: "Acme Panel",
        pluginVersion: "1.0.0",
        id: "slot-1",
        displayName: "Panel",
        type: "detailTab",
        entityTypes: ["agent"],
        taskSidePanel: { availabilityPath: "/agents/:entityId/ready" },
        chatEmbed: {
          availabilityPath: "/agents/:entityId/embed",
          activation: { namespace: "acme", activityKey: "used" },
        },
      },
    ];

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
          session: { id: "s1", userId: "user-1" },
          user: { id: "user-1", email: "user@example.test", name: "User", image: null },
          sentryDsn: null,
        });
      }
      if (pathname === "/api/cli-auth/me") {
        return json({
          source: "session",
          userId: "user-1",
          isInstanceAdmin: false,
          companyIds: [COMPANY_ID],
          memberships: [{ companyId: COMPANY_ID, status: "active", membershipRole: "owner" }],
        });
      }
      if (/^\/api\/issues\/[^/]+$/.test(pathname)) {
        const ref = decodeURIComponent(pathname.slice("/api/issues/".length));
        return json(liveState.issuesByRef.get(ref) ?? liveState.issue ?? BASE_ISSUE);
      }
      if (/^\/api\/issues\/[^/]+\/documents\/plan$/.test(pathname)) {
        return json({ error: "Not found" }, 404);
      }
      if (/^\/api\/issues\/[^/]+\/recent-comments$/.test(pathname)) {
        return json({ comments: [], hasMore: false, oldestCommentId: null, latestCommentId: null });
      }
      if (/^\/api\/issues\/[^/]+\/tree-control\/state$/.test(pathname)) {
        return json({ activePauseHold: null });
      }
      if (/^\/api\/issues\/[^/]+\/queued-comments$/.test(pathname)) {
        return json({ queues: [], items: [], entries: [], revision: "rev-1" });
      }
      if (/^\/api\/issues\/[^/]+\/(chat-handoffs|decision-receipts)$/.test(pathname)) {
        return json({ items: [], nextCursor: null });
      }
      if (/^\/api\/issues\/[^/]+\/live-runs$/.test(pathname)) {
        return json(liveState.liveRuns);
      }
      if (/^\/api\/issues\/[^/]+\/runs$/.test(pathname)) {
        return json(liveState.recentRuns);
      }
      if (/^\/api\/issues\/[^/]+\/(chat-binding|active-run|runner-goal|context-usage)$/.test(pathname)) {
        return json(null);
      }
      if (/^\/api\/companies\/[^/]+\/email\/tasks\/[^/]+$/.test(pathname)) {
        return json(null);
      }
      if (pathname === `/api/companies/${COMPANY_ID}/agents`) {
        return json([AGENT]);
      }
      if (pathname === `/api/companies/${COMPANY_ID}/access/user-directory`) {
        return json({ users: [] });
      }
      return json([]);
    }) as typeof fetch;

    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000, gcTime: 300_000 } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("in conversationMode, gates task-only tree-holds off permanently and defers secondary per-issue endpoints until after post-paint settle", async () => {
    const chatIssue: Issue = {
      ...BASE_ISSUE,
      id: "cccc3333-3333-4333-8333-333333333333",
      identifier: "ACME-201",
      title: "Chat with Builder",
      conversationAgentId: AGENT.id,
      conversationUserId: "user-1",
      assigneeAgentId: AGENT.id,
    };
    const olderRunId = "66666666-6666-4666-8666-666666666666";
    const latestRunId = "77777777-7777-4777-8777-777777777777";
    liveState.issue = chatIssue;
    liveState.issuesByRef.set(chatIssue.id, chatIssue);
    liveState.issuesByRef.set(chatIssue.identifier!, chatIssue);
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT]);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: "user-1" },
      user: { id: "user-1", email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.access.currentBoardAccess, {
      source: "session",
      userId: "user-1",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
      memberships: [{ companyId: COMPANY_ID, status: "active", membershipRole: "owner" }],
    });
    client.setQueryData(queryKeys.instance.experimentalSettings, {
      enableAgentChat: true,
      enableExternalObjects: true,
      enableClassicTaskInterface: false,
    });
    seedBootstrap(chatIssue.id, chatIssue, {
      recentComments: {
        comments: [
          {
            id: "c3333333-3333-4333-8333-333333333333",
            companyId: COMPANY_ID,
            issueId: chatIssue.id,
            authorAgentId: AGENT.id,
            authorUserId: null,
            authorType: "agent",
            origin: "comment",
            body: "Earlier message from older run",
            createdByRunId: olderRunId,
            createdAt: new Date("2026-08-01T10:01:00.000Z"),
            updatedAt: new Date("2026-08-01T10:01:00.000Z"),
          },
          {
            id: "c4444444-4444-4444-8444-444444444444",
            companyId: COMPANY_ID,
            issueId: chatIssue.id,
            authorAgentId: AGENT.id,
            authorUserId: null,
            authorType: "agent",
            origin: "comment",
            body: "Latest message",
            createdByRunId: latestRunId,
            createdAt: new Date("2026-08-01T10:02:00.000Z"),
            updatedAt: new Date("2026-08-01T10:02:00.000Z"),
          },
        ] as never,
        hasMore: false,
        oldestCommentId: "c3333333-3333-4333-8333-333333333333",
        latestCommentId: "c4444444-4444-4444-8444-444444444444",
      },
      recentRuns: [
        {
          runId: latestRunId,
          status: "succeeded",
          agentId: AGENT.id,
          adapterType: "paperclip_runner",
          runtimeMode: "paperclip_runner",
          createdAt: "2026-08-01T10:01:30.000Z",
          startedAt: "2026-08-01T10:01:31.000Z",
          finishedAt: "2026-08-01T10:02:00.000Z",
          hasStoredOutput: false,
          logBytes: 0,
        },
      ] as never,
    });
    requests.length = 0;

    await act(async () => {
      root.render(
        <Providers client={client} initialEntry={{ pathname: "/ACME/chats/builder", key: "nav-chat-1" } as never}>
          <Routes>
            <Route
              path="/:companyPrefix/chats/:agentRef"
              element={
                <TaskDetailSurface
                  conversation={{
                    agent: AGENT,
                    issue: chatIssue,
                    ensureIssue: async () => chatIssue,
                  }}
                />
              }
            />
          </Routes>
        </Providers>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Before post-paint settle: messages are visible and secondary/task-only endpoints have NOT fired.
    expect(container.textContent).toContain("Latest message");
    expect(requests.filter((r) => r.includes("/tree-holds"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/tree-control/state"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/external-objects"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/feedback-votes"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/plugin-chat-embeds"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/runner-goal"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/queued-comments"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/runs?runIds="))).toEqual([]);

    // Advance timers past post-paint + idle settle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    // Task-only tree-holds must NEVER fire in conversation mode.
    expect(requests.filter((r) => r.includes("/tree-holds"))).toEqual([]);

    // Needed conversation-mode secondary endpoints (including pause-hold state) load cleanly after settle.
    expect(requests.filter((r) => r.includes(`/issues/${chatIssue.id}/tree-control/state`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${chatIssue.id}/feedback-votes`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${chatIssue.id}/runner-goal`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${chatIssue.id}/plugin-chat-embeds`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${chatIssue.id}/external-objects`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${chatIssue.id}/queued-comments`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${chatIssue.id}/runs?runIds=${olderRunId}`))).toHaveLength(1);
  });

  it("in conversationMode with an active run, fetches queued-comments immediately without waiting for post-paint settle", async () => {
    const activeRunId = "88888888-8888-4888-8888-888888888888";
    const chatIssue: Issue = {
      ...BASE_ISSUE,
      id: "dddd4444-4444-4444-8444-444444444444",
      identifier: "ACME-202",
      title: "Active Chat",
      status: "in_progress",
      executionRunId: activeRunId,
      conversationAgentId: AGENT.id,
      conversationUserId: "user-1",
      assigneeAgentId: AGENT.id,
    };
    liveState.issue = chatIssue;
    liveState.issuesByRef.set(chatIssue.id, chatIssue);
    liveState.liveRuns = [
      { id: activeRunId, status: "running", agentId: AGENT.id, adapterType: "paperclip_runner" },
    ];
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT]);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: "user-1" },
      user: { id: "user-1", email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    seedBootstrap(chatIssue.id, chatIssue, {
      liveRuns: liveState.liveRuns as never,
      activeRun: {
        id: activeRunId,
        status: "running",
        agentId: AGENT.id,
        adapterType: "paperclip_runner",
      } as never,
    });
    requests.length = 0;

    await act(async () => {
      root.render(
        <Providers client={client} initialEntry={{ pathname: "/ACME/chats/builder", key: "nav-chat-2" } as never}>
          <Routes>
            <Route
              path="/:companyPrefix/chats/:agentRef"
              element={
                <TaskDetailSurface
                  conversation={{
                    agent: AGENT,
                    issue: chatIssue,
                    ensureIssue: async () => chatIssue,
                  }}
                />
              }
            />
          </Routes>
        </Providers>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requests.filter((r) => r.includes(`/issues/${chatIssue.id}/queued-comments`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes("/runner-goal"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/tree-holds"))).toEqual([]);
    expect(requests.filter((r) => r.includes("/tree-control/state"))).toEqual([]);
  });

  it("in task-detail mode, preserves tree-control, tree-holds, and secondary per-issue queries after paint", async () => {
    const taskIssue: Issue = {
      ...BASE_ISSUE,
      conversationAgentId: null,
    };
    liveState.issue = taskIssue;
    liveState.issuesByRef.set(taskIssue.id, taskIssue);
    liveState.issuesByRef.set(taskIssue.identifier!, taskIssue);
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT]);
    client.setQueryData(queryKeys.auth.session, {
      session: { id: "s1", userId: "user-1" },
      user: { id: "user-1", email: "user@example.test", name: "User", image: null },
      sentryDsn: null,
    });
    client.setQueryData(queryKeys.access.currentBoardAccess, {
      source: "session",
      userId: "user-1",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
      memberships: [{ companyId: COMPANY_ID, status: "active", membershipRole: "owner" }],
    });
    seedBootstrap(ISSUE_KEY, taskIssue);
    requests.length = 0;

    await act(async () => {
      root.render(
        <Providers client={client} initialEntry={`/ACME/issues/${ISSUE_KEY}`}>
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Providers>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(requests.filter((r) => r.includes(`/issues/${ISSUE_KEY}/tree-control/state`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${ISSUE_KEY}/tree-holds`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${ISSUE_KEY}/feedback-votes`))).toHaveLength(1);
    expect(requests.filter((r) => r.includes(`/issues/${ISSUE_UUID}/runner-goal`))).toHaveLength(1);
  });
});
