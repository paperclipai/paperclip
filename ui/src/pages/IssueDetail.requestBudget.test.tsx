// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue, LiveEvent } from "@paperclipai/shared";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { DialogProvider } from "../context/DialogContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { createAppQueryClient } from "@/lib/query-client";
import { createConnectivityStore } from "@/lib/connectivity";
import { isRestoredSavedRead, recordTaskOpen, startPersistedQueryCache } from "@/lib/persisted-query-cache";
import * as duetPrompts from "@/lib/duet-setup-prompt";
import { resetIssueChatBootstrapsForTest } from "@/lib/issue-chat-bootstrap";
import { seedIssueChatBootstrap } from "@/lib/issueChatBootstrapCache";
import { prefetchIssueChatHistory } from "@/lib/issue-chat-history-queries";
import { useIssueNavigationPrefetch } from "@/hooks/useIssueNavigationPrefetch";
import { shouldReconcileOnInitialHealthyOpen } from "@/lib/live-invalidation-policy";
import { useIssueChatBinding } from "@/components/chat/ExternallyConnectedTaskBanner";
import { useRunnerGoalControl } from "@/components/task-chat/RunnerGoalWidget";
import { __liveUpdatesTestUtils } from "../context/LiveUpdatesProvider";
import { IssueDetail, TaskDetailSurface } from "./IssueDetail";
import "../adapters";

const { CompanyLiveConnectionContext, LiveEventSubscriptionContext } = __liveUpdatesTestUtils;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const ISSUE_UUID = "11111111-1111-4111-8111-111111111111";
const ISSUE_KEY = "ACME-42";
const RUN_ID = "33333333-3333-4333-8333-333333333333";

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

const BASE_ISSUE: Issue = {
  id: ISSUE_UUID,
  companyId: COMPANY_ID,
  projectId: null,
  projectWorkspaceId: null,
  goalId: null,
  parentId: null,
  title: "Optimize task detail request storm",
  description: "Ensure single bootstrap and instant warm reopen.",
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
  agent: null as Agent | null,
  respond: null as (() => Record<string, unknown>) | null,
  firstLiveRuns: null as Promise<unknown[]> | null,
  holdBootstrap: null as Promise<void> | null,
  issue: null as Issue | null,
  issuesByRef: new Map<string, Issue>(),
  liveRuns: [] as Array<Record<string, unknown>>,
  recentRuns: [] as Array<Record<string, unknown>>,
  interactions: [] as Array<Record<string, unknown>>,
  queue: null as Record<string, unknown> | null,
  pluginSlots: [] as Array<Record<string, unknown>>,
  pluginEmbeds: [] as Array<Record<string, unknown>>,
  slowCoordinatorOverlays: false,
  slowMentionPoolResolve: null as (() => void) | null,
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

function Providers({ client, initialEntry, children }: { client: QueryClient; initialEntry: string | { pathname: string; state?: unknown }; children: ReactNode }) {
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

describe("IssueDetail request budget, live-runs dedupe, quiet polling, and instant warm reopen", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let requests: string[];
  let abortedRequests: string[];
  let originalFetch: typeof globalThis.fetch;
  let disposeSavedCache: (() => void) | undefined;

  const renderPage = () => (
    <Providers client={client} initialEntry={`/ACME/issues/${ISSUE_KEY}`}>
      <Routes>
        <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
      </Routes>
    </Providers>
  );

  beforeEach(() => {
    resetIssueChatBootstrapsForTest();
    window.localStorage.clear();
    window.sessionStorage.clear();
    requests = [];
    abortedRequests = [];
    liveState.connected = true;
    liveState.agent = null;
    liveState.respond = null;
    liveState.firstLiveRuns = null;
    liveState.holdBootstrap = null;
    liveState.issue = { ...BASE_ISSUE };
    liveState.issuesByRef = new Map();
    liveState.liveRuns = [];
    liveState.pluginEmbeds = [];
    liveState.interactions = [];
    liveState.queue = null;
    liveState.slowCoordinatorOverlays = false;
    liveState.slowMentionPoolResolve = null;
    liveState.recentRuns = [
      {
        runId: RUN_ID,
        status: "failed",
        agentId: AGENT.id,
        adapterType: "claude_local",
        runtimeMode: "legacy",
        createdAt: "2026-08-01T10:00:00.000Z",
        startedAt: "2026-08-01T10:00:01.000Z",
        finishedAt: "2026-08-01T10:01:00.000Z",
        hasStoredOutput: true,
        logBytes: 64,
      },
    ];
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
        taskSidePanel: {
          availabilityPath: "/agents/:entityId/ready",
        },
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
      const fullPath = `${pathname}${url.search}`;
      const method = (init?.method ?? "GET").toUpperCase();
      const label = `${method} ${fullPath}`;
      requests.push(label);
      init?.signal?.addEventListener("abort", () => {
        abortedRequests.push(label);
      });
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (pathname === "/api/auth/get-session") {
        return json({
          session: { id: "s1", userId: "user-1" },
          user: { id: "user-1", email: "user@example.test", name: "User", image: null },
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
      if (pathname === `/api/companies/${COMPANY_ID}/issues/chat-bootstrap`) {
        const currentIssue = liveState.issue ?? BASE_ISSUE;
        const response = json({
          items: [
            {
              ref: url.searchParams.get("ids") ?? ISSUE_KEY,
              issue: currentIssue,
              recentComments: { comments: [], hasMore: false, oldestCommentId: null, latestCommentId: null },
              commentInputFacts: [],
              recentActivity: [],
              recentRuns: liveState.recentRuns,
              interactions: liveState.interactions,
              attachments: [],
              liveRuns: liveState.firstLiveRuns ? undefined : liveState.liveRuns,
              activeRun: null,
            },
          ],
        });
        if (liveState.holdBootstrap) await liveState.holdBootstrap;
        return response;
      }
      if (/^\/api\/issues\/[^/]+$/.test(pathname)) {
        const ref = decodeURIComponent(pathname.slice("/api/issues/".length));
        return json(liveState.issuesByRef.get(ref) ?? liveState.issue ?? BASE_ISSUE);
      }
      if (/^\/api\/heartbeat-runs\/[^/]+\/log$/.test(pathname)) {
        return json({
          store: "local",
          logRef: "log-1",
          content: JSON.stringify({ ts: "2026-08-01T10:00:10.000Z", stream: "stdout", chunk: "hello world" }) + "\n",
        });
      }
      if (/^\/api\/issues\/[^/]+\/documents\/plan$/.test(pathname)) {
        return json({ error: "Not found" }, 404);
      }
      if (/^\/api\/issues\/[^/]+\/recent-comments$/.test(pathname)) {
        return json({ comments: [], hasMore: false, oldestCommentId: null, latestCommentId: null });
      }
      if (/^\/api\/issues\/[^/]+\/(chat-handoffs|decision-receipts)$/.test(pathname)) {
        if (liveState.slowCoordinatorOverlays) {
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return json({ items: [], nextCursor: null });
      }
      if (/^\/api\/issues\/[^/]+\/plugin-chat-embeds$/.test(pathname)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return json(liveState.pluginEmbeds);
      }
      if (pathname === `/api/companies/${COMPANY_ID}/environments`) {
        return json([
          {
            id: "env-1",
            companyId: COMPANY_ID,
            name: "Computer VM",
            driver: "plugin",
            pluginDriver: { pluginKey: "acme.panel", driverKey: "computer-vm" },
          },
        ]);
      }
      if (pathname === `/api/companies/${COMPANY_ID}/issues` && url.searchParams.get("limit") === "100" && liveState.slowMentionPoolResolve !== null) {
        await new Promise<void>((resolve) => {
          liveState.slowMentionPoolResolve = resolve;
        });
        return json([]);
      }
      if (/^\/api\/issues\/[^/]+\/queued-comments$/.test(pathname)) {
        return json(liveState.queue ?? { queues: [], items: [], entries: [], revision: "rev-1" });
      }
      if (method === "POST" && pathname.endsWith("/interactions/question-1/respond") && liveState.respond) {
        return json(liveState.respond());
      }
      const resolution = /^\/api\/issues\/[^/]+\/interactions\/([^/]+)\/(accept|reject)$/.exec(pathname);
      if (resolution) {
        // The server saves the response behind the running turn before it answers.
        const status = resolution[2] === "accept" ? "accepted" : "rejected";
        const resolved: Record<string, unknown> = { ...liveState.interactions.find(row => row.id === resolution[1]), status, resolvedByUserId: "user-1", resolvedAt: "2026-08-01T10:03:00.000Z", result: { version: 1, outcome: status } };
        liveState.interactions = [resolved];
        liveState.queue = { issueId: ISSUE_UUID, queueId: "queue-1", state: "deferred", targetRunId: RUN_ID, revision: "rev-2", protocol: "paperclip_runner_v1", steeringDisposition: "unsupported",
          entries: [{ position: 0, canEdit: false, canDiscard: false, comment: { id: resolved.id, companyId: COMPANY_ID, issueId: ISSUE_UUID, authorUserId: "user-1", authorAgentId: null, body: `Response: ${status}`, createdAt: resolved.resolvedAt, updatedAt: resolved.resolvedAt },
            source: { kind: "interaction", interactionId: resolved.id, interactionKind: "request_confirmation", requiresFreshSession: true } }] };
        return json(resolved);
      }
      if (/^\/api\/issues\/[^/]+\/interactions$/.test(pathname)) return json(liveState.interactions);
      if (/^\/api\/issues\/[^/]+\/live-runs$/.test(pathname)) {
        return json(liveState.firstLiveRuns ? await liveState.firstLiveRuns : liveState.liveRuns);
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
        return json([liveState.agent ?? AGENT]);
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
    disposeSavedCache?.();
    disposeSavedCache = undefined;
    client.clear();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function settleUi(cycles = 6) {
    for (let i = 0; i < cycles; i += 1) {
      await act(async () => {
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 15));
      });
    }
  }

  it("shares one in-flight chat-bootstrap across :key and :uuid hooks without self-invalidating live-runs, fetching 404 plan/documents, or firing unbootstrapped satellite requests", async () => {
    await act(async () => {
      root.render(
        <Providers
          client={client}
          initialEntry={{
            pathname: `/ACME/issues/${ISSUE_KEY}`,
            state: {
              issueDetailHeaderSeed: {
                id: ISSUE_UUID,
                identifier: ISSUE_KEY,
                title: BASE_ISSUE.title,
                status: BASE_ISSUE.status,
              },
            },
          }}
        >
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Providers>,
      );
    });
    await settleUi(8);

    const bootstrapCalls = requests.filter((r) => r.includes("/issues/chat-bootstrap"));
    const coreCalls = requests.filter((r) => r.includes("?view=core"));
    const planCalls = requests.filter((r) => r.includes("/documents/plan"));
    const documentsListCalls = requests.filter((r) => /\/api\/issues\/[^/]+\/documents$/.test(r.split(" ")[1] ?? ""));
    const liveRunsCalls = requests.filter((r) => r.includes("/live-runs") && !r.includes(`/companies/${COMPANY_ID}/live-runs`));
    const queuedCommentsCalls = requests.filter((r) => r.includes("/queued-comments"));
    const chatBindingCalls = requests.filter((r) => r.includes("/chat-binding"));
    const emailThreadCalls = requests.filter((r) => r.includes("/email/tasks/"));
    const runnerGoalCalls = requests.filter((r) => r.includes("/runner-goal"));
    const mentionPoolCalls = requests.filter((r) => r.includes(`/api/companies/${COMPANY_ID}/issues?`) && r.includes("limit=100"));

    expect(bootstrapCalls).toEqual([`GET /api/companies/${COMPANY_ID}/issues/chat-bootstrap?ids=${ISSUE_KEY}`]);
    expect(coreCalls).toHaveLength(0);
    expect(planCalls).toHaveLength(0);
    expect(documentsListCalls).toHaveLength(0);
    expect(liveRunsCalls).toHaveLength(0);
    expect(queuedCommentsCalls).toHaveLength(1);
    expect(chatBindingCalls.length).toBeLessThanOrEqual(1);
    expect(emailThreadCalls.length).toBeLessThanOrEqual(1);
    expect(runnerGoalCalls).toHaveLength(0);
    for (const call of mentionPoolCalls) {
      expect(call).toContain("view=index");
    }

    // Warm reopen renders immediately on frame 1 with 0 TaskChatLoadingShell flash and 0 run log or satellite refetches!
    const logCallsBeforeReopen = requests.filter((r) => r.includes("/heartbeat-runs/")).length;
    expect(logCallsBeforeReopen).toBe(1);
    expect(container.querySelector('[data-testid="task-chat-loading-shell"]')).toBeNull();

    act(() => {
      root.render(
        <Providers client={client} initialEntry="/ACME/agents">
          <div>Agents page</div>
        </Providers>,
      );
    });

    requests.length = 0;
    act(() => {
      root.render(renderPage());
    });
    // Synchronous frame 1 check: must NOT flash TaskChatLoadingShell!
    expect(container.querySelector('[data-testid="task-chat-loading-shell"]')).toBeNull();
    await settleUi(4);
    expect(requests.filter((r) => r.includes("/heartbeat-runs/"))).toHaveLength(0);
    expect(requests.filter((r) => r.includes("/issues/chat-bootstrap"))).toHaveLength(0);
    expect(requests.filter((r) => r.includes("/queued-comments"))).toHaveLength(0);
    expect(requests.filter((r) => r.includes("/chat-binding"))).toHaveLength(0);
    expect(requests.filter((r) => r.includes("/email/tasks/"))).toHaveLength(0);
  });

  it("does not poll runs?view=recent or queued-comments every 1s when WebSocket is connected", async () => {
    vi.useFakeTimers();
    liveState.issue = { ...BASE_ISSUE, status: "in_progress", executionRunId: RUN_ID };
    liveState.liveRuns = [{ id: RUN_ID, status: "running", agentId: AGENT.id, adapterType: "claude_local" }];
    liveState.recentRuns = [
      {
        runId: RUN_ID,
        status: "running",
        agentId: AGENT.id,
        adapterType: "claude_local",
        runtimeMode: "legacy",
        createdAt: "2026-08-01T10:00:00.000Z",
      },
    ];

    await act(async () => {
      root.render(renderPage());
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    requests.length = 0;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });

    const recentRunsPolls = requests.filter((r) => r.includes("/runs"));
    const queuedCommentPolls = requests.filter((r) => r.includes("/queued-comments"));
    expect(recentRunsPolls).toEqual([]);
    expect(queuedCommentPolls).toEqual([]);
  });

  it("requires hover dwell before firing navigation prefetch so sweeping across task links fires 0 requests", async () => {
    vi.useFakeTimers();
    function SweepRow({ id }: { id: string }) {
      const handlers = useIssueNavigationPrefetch(id, BASE_ISSUE);
      return <a href={`/issues/${id}`} data-testid={id} {...handlers}>{id}</a>;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <div>
            <SweepRow id="ACME-1" />
            <SweepRow id="ACME-2" />
            <SweepRow id="ACME-3" />
          </div>
        </QueryClientProvider>,
      );
    });

    requests.length = 0;
    for (const id of ["ACME-1", "ACME-2", "ACME-3"]) {
      const link = container.querySelector<HTMLAnchorElement>(`[data-testid="${id}"]`)!;
      act(() => {
        link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      act(() => {
        link.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(requests).toHaveLength(0);
  });

  it("skips initial healthy WebSocket onopen invalidation for freshly fetched live-runs and off-surface attention queries while reconciling active attention surfaces and per-entity detail reads", () => {
    const now = 100_000;
    const freshState = { data: { id: ISSUE_UUID }, dataUpdatedAt: now - 1_500, fetchStatus: "idle" };
    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        { queryKey: queryKeys.issues.liveRuns(ISSUE_KEY), state: freshState },
        { now, isRestoredSavedRead: false, onAttentionSurface: false },
      ),
    ).toBe(false);
    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        { queryKey: [...queryKeys.attention(COMPANY_ID), "history", "recent", "mine"], state: freshState },
        { now, isRestoredSavedRead: false, onAttentionSurface: false },
      ),
    ).toBe(false);
    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        { queryKey: [...queryKeys.attention(COMPANY_ID), "history", "recent", "mine"], state: freshState },
        { now, isRestoredSavedRead: false, onAttentionSurface: true },
      ),
    ).toBe(true);
    // Per-entity detail queries still reconcile the read-before-subscribe gap on initial healthy open
    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        { queryKey: queryKeys.issues.detail(ISSUE_KEY), state: freshState },
        { now, isRestoredSavedRead: false, onAttentionSurface: false },
      ),
    ).toBe(true);
    // Restored saved reads and stale (>10s) queries still reconcile
    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        { queryKey: queryKeys.issues.liveRuns(ISSUE_KEY), state: freshState },
        { now, isRestoredSavedRead: true, onAttentionSurface: false },
      ),
    ).toBe(true);
    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        { queryKey: queryKeys.issues.liveRuns(ISSUE_KEY), state: { ...freshState, dataUpdatedAt: now - 12_000 } },
        { now, isRestoredSavedRead: false, onAttentionSurface: false },
      ),
    ).toBe(true);
  });

  it("skips GET /issues/:id/chat-binding when skipExternalBinding is true while fetching normally when false", async () => {
    function BindingProbe({ skip }: { skip: boolean }) {
      const { binding, isLoading } = useIssueChatBinding(COMPANY_ID, ISSUE_UUID, skip);
      return <output data-testid="binding">{isLoading ? "loading" : binding?.provider ?? "none"}</output>;
    }

    requests.length = 0;
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <BindingProbe skip={true} />
        </QueryClientProvider>,
      );
    });
    await settleUi(2);
    expect(requests.filter((r) => r.includes("/chat-binding"))).toHaveLength(0);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <BindingProbe skip={false} />
        </QueryClientProvider>,
      );
    });
    await settleUi(2);
    expect(requests.filter((r) => r.includes("/chat-binding"))).toHaveLength(1);
  });

  it("prefers unsupported fallback over cached runner-goal data when agent transitions from paperclip_runner to legacy adapter", async () => {
    client.setQueryData(queryKeys.issues.runnerGoal(ISSUE_UUID, AGENT.id), {
      issueId: ISSUE_UUID,
      agentId: AGENT.id,
      adapterType: "paperclip_runner",
      sessionId: "sess-1",
      capability: {
        availability: "available",
        verified: true,
        actions: ["set", "pause", "resume", "clear"],
        autonomousUpdates: true,
        persistentAcrossResume: true,
        maxObjectiveChars: 4_000,
        tokenBudgetControl: true,
        usageReporting: true,
        reasonCode: null,
        reason: null,
      },
      goal: { objective: "Ship it", status: "active", workingNow: true },
      workingNow: true,
      activeRunId: null,
      pendingAction: null,
      revision: 1,
      observedAt: null,
    });

    function GoalProbe({ adapterType }: { adapterType: Agent["adapterType"] }) {
      const control = useRunnerGoalControl(ISSUE_UUID, AGENT.id, { adapterType, adapterConfig: {} });
      return <output data-testid="goal-avail">{control.data?.capability.availability ?? "none"}</output>;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <GoalProbe adapterType="paperclip_runner" />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="goal-avail"]')?.textContent).toBe("available");

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <GoalProbe adapterType="claude_local" />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="goal-avail"]')?.textContent).toBe("unsupported");
  });

  const seedEmptyBootstrap = (
    ref: string,
    issue: Issue,
    requestedAt = Date.now(),
    extra: Partial<Parameters<typeof seedIssueChatBootstrap>[1]> = {},
  ) =>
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
        ...extra,
      },
      { companyId: COMPANY_ID, requestedAt },
    );

  it("reuses the omitted run to join a task's first fast reply when reopening after a follow-up", async () => {
    const newer = "55555555-5555-4555-8555-555555555555";
    const reply = (id: string, body: string, runId: string | null, at: string) => ({
      id, companyId: COMPANY_ID, issueId: ISSUE_UUID, authorAgentId: AGENT.id, authorUserId: null,
      authorType: "agent", origin: runId ? "comment" : "fast_response", body, createdByRunId: runId,
      fastResponseSourceCommentId: runId ? undefined : null,
      createdAt: new Date(at), updatedAt: new Date(at),
    });
    const comments = [
      reply("c1111111-1111-4111-8111-111111111111", "Checking the load time.", null, "2026-08-01T10:00:02Z"),
      reply("c2222222-2222-4222-8222-222222222222", "It opens instantly.", RUN_ID, "2026-08-01T10:01:00Z"),
      reply("c3333333-3333-4333-8333-333333333333", "I repeated the test.", newer, "2026-08-01T10:02:00Z"),
    ];
    const earlier = { ...liveState.recentRuns[0], status: "succeeded", hasStoredOutput: false, logBytes: 0 };
    seedEmptyBootstrap(ISSUE_KEY, BASE_ISSUE, Date.now(), {
      recentComments: { comments: comments as never, hasMore: false, latestCommentId: comments[2].id },
      recentRuns: [
        { ...earlier, runId: newer, createdAt: "2026-08-01T10:01:30Z", startedAt: "2026-08-01T10:01:31Z", finishedAt: "2026-08-01T10:02:00Z" },
        earlier,
      ] as never,
    });
    await act(async () => {
      root.render(renderPage());
    });
    await settleUi(6);
    expect(container.textContent).toContain(comments[0].body);
    expect(container.textContent).toContain(comments[1].body);
    expect(container.querySelector(`#comment-${comments[0].id} [data-testid="task-chat-bubble-actions"]`)).toBeNull();
    expect(container.querySelector(`#comment-${comments[1].id} [data-testid="task-chat-agent-identity"]`)).toBeNull();
    expect(requests.filter(request => request.includes("/runs?runIds="))).toEqual([]);
  });

  it("fires 0 live-runs when preloaded 12s earlier, 0 GET /api/agents/:id when agent is in roster, and 1 clean un-aborted plugin-chat-embeds across task switch + initial socket settlement", async () => {
    liveState.connected = false;
    liveState.pluginSlots = [{ ...liveState.pluginSlots[0], agentEnvironmentDriver: "computer-vm" }];
    liveState.pluginEmbeds = [
      { runId: RUN_ID, agentId: AGENT.id, pluginKey: "acme.panel", slotId: "slot-1", lastSeq: 1, recordedAt: "2026-08-01T10:00:05.000Z" },
    ];
    const firstIssue: Issue = { ...BASE_ISSUE, id: "99999999-9999-4999-8999-999999999999", identifier: "ACME-1", issueNumber: 1 };
    for (const [k, v] of [["ACME-1", firstIssue], [firstIssue.id, firstIssue], [ISSUE_KEY, BASE_ISSUE], [ISSUE_UUID, BASE_ISSUE]] as const) {
      liveState.issuesByRef.set(k, v);
    }
    seedEmptyBootstrap("ACME-1", firstIssue);

    let navigateTo!: (path: string) => void;
    function NavController() {
      const nav = useNavigate();
      navigateTo = (path: string) => nav(path);
      return null;
    }

    const renderIssueRoutes = () => (
      <Providers client={client} initialEntry="/ACME/issues/ACME-1">
        <NavController />
        <Routes>
          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
        </Routes>
      </Providers>
    );

    await act(async () => { root.render(renderIssueRoutes()); });
    await settleUi(6);

    // Preload ISSUE_KEY 12s ago (inside 30s bootstrap window, outside old 5s window)
    seedEmptyBootstrap(ISSUE_KEY, BASE_ISSUE, Date.now() - 12_000);
    await prefetchIssueChatHistory(client, ISSUE_KEY, { issue: BASE_ISSUE, staleTime: 30_000 });
    requests.length = 0;
    abortedRequests.length = 0;

    await act(async () => { navigateTo(`/ACME/issues/${ISSUE_KEY}`); });
    await settleUi(3);
    liveState.connected = true;
    await act(async () => { root.render(renderIssueRoutes()); });
    await settleUi(6);

    expect(requests.filter((r) => r.includes(`/issues/${ISSUE_KEY}/live-runs`) || r.includes(`/issues/${ISSUE_UUID}/live-runs`))).toEqual([]);
    expect(requests.filter((r) => /^GET \/api\/agents\/[^/]+/.test(r))).toEqual([]);
    expect(requests.filter((r) => r.includes(`/issues/${ISSUE_UUID}/plugin-chat-embeds`))).toHaveLength(1);
    expect(abortedRequests.filter((r) => r.includes("/plugin-chat-embeds"))).toEqual([]);
  });

  it("fires 0 createdFromIssueId requests on /chats, shares 1 un-aborted mention-pool index fetch across thread switches, and reveals preloaded chats on frame 0 with 0 skeleton flash", async () => {
    const secondAgent: Agent = { ...AGENT, id: "agent-2", name: "Advisor", urlKey: "advisor" };
    const firstChat: Issue = {
      ...BASE_ISSUE, id: "aaaa1111-1111-4111-8111-111111111111", identifier: "ACME-101",
      conversationAgentId: AGENT.id, conversationUserId: "user-1", assigneeAgentId: AGENT.id,
    };
    const secondChat: Issue = {
      ...BASE_ISSUE, id: "bbbb2222-2222-4222-8222-222222222222", identifier: "ACME-102", title: "Chat with Advisor",
      conversationAgentId: secondAgent.id, conversationUserId: "user-1", assigneeAgentId: secondAgent.id,
    };
    const olderRunId = "44444444-4444-4444-8444-444444444444";
    const latestRunId = "55555555-5555-4555-8555-555555555555";
    for (const chat of [firstChat, secondChat]) {
      liveState.issuesByRef.set(chat.id, chat);
      liveState.issuesByRef.set(chat.identifier!, chat);
    }
    client.setQueryData(queryKeys.agents.list(COMPANY_ID), [AGENT, secondAgent]);
    seedEmptyBootstrap(firstChat.id, firstChat);

    const makeReply = (id: string, body: string, runId: string, createdAt: string) => ({
      id, companyId: COMPANY_ID, issueId: secondChat.id, authorAgentId: secondAgent.id, authorUserId: null,
      authorType: "agent", origin: "comment", body, createdByRunId: runId,
      createdAt: new Date(createdAt), updatedAt: new Date(createdAt),
    });
    seedEmptyBootstrap(secondChat.id, secondChat, Date.now(), {
      recentComments: {
        comments: [
          makeReply("c1111111-1111-4111-8111-111111111111", "Earlier preloaded reply", olderRunId, "2026-08-01T10:01:00.000Z"),
          makeReply("c2222222-2222-4222-8222-222222222222", "Instant preloaded reply", latestRunId, "2026-08-01T10:02:00.000Z"),
        ] as never,
        hasMore: false,
        oldestCommentId: "c1111111-1111-4111-8111-111111111111",
        latestCommentId: "c2222222-2222-4222-8222-222222222222",
      },
      recentRuns: [
        {
          runId: latestRunId, status: "succeeded", agentId: secondAgent.id, adapterType: "claude_local", runtimeMode: "legacy",
          createdAt: "2026-08-01T10:01:30.000Z", startedAt: "2026-08-01T10:01:31.000Z", finishedAt: "2026-08-01T10:02:00.000Z",
          hasStoredOutput: false, logBytes: 0,
        },
      ] as never,
    });

    liveState.slowMentionPoolResolve = () => {};
    requests.length = 0;
    abortedRequests.length = 0;

    let navigateChat!: (path: string) => void;
    function ChatNavController() {
      const nav = useNavigate();
      navigateChat = (path: string) => nav(path);
      return null;
    }

    await act(async () => {
      root.render(
        <Providers client={client} initialEntry={{ pathname: "/ACME/chats/builder", key: "nav-1" } as never}>
          <ChatNavController />
          <Routes>
            <Route path="/:companyPrefix/chats/builder" element={<TaskDetailSurface key="builder:user-1" conversation={{ agent: AGENT, issue: firstChat, ensureIssue: async () => firstChat }} />} />
            <Route path="/:companyPrefix/chats/advisor" element={<TaskDetailSurface key="advisor:user-1" conversation={{ agent: secondAgent, issue: secondChat, ensureIssue: async () => secondChat }} />} />
          </Routes>
        </Providers>,
      );
    });
    await settleUi(22);

    const isMentionPoolCall = (r: string) => r.includes(`/api/companies/${COMPANY_ID}/issues?`) && r.includes("limit=100");
    expect(requests.filter(isMentionPoolCall)).toHaveLength(1);
    liveState.slowCoordinatorOverlays = true;

    act(() => { navigateChat("/ACME/chats/advisor"); });
    expect(container.querySelector('[data-testid="task-chat-loading-shell"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    expect(container.textContent).toContain("Instant preloaded reply");

    liveState.slowMentionPoolResolve?.();
    liveState.slowMentionPoolResolve = null;
    await settleUi(6);

    expect(requests.filter((r) => r.includes("createdFromIssueId="))).toEqual([]);
    expect(requests.filter(isMentionPoolCall)).toHaveLength(1);
    expect(abortedRequests.filter(isMentionPoolCall)).toEqual([]);
  });

  it("fetches fresh live-runs when opening a task 10s after an empty preload if a run started while it was not visible", async () => {
    liveState.connected = true;
    liveState.issuesByRef.set(ISSUE_KEY, BASE_ISSUE);
    liveState.issuesByRef.set(ISSUE_UUID, BASE_ISSUE);
    seedEmptyBootstrap(ISSUE_KEY, BASE_ISSUE, Date.now() - 10_000);
    // While hidden, company live-runs reflected a newly started run for BASE_ISSUE.id.
    client.setQueryData(queryKeys.liveRuns(COMPANY_ID), [
      {
        id: "run-started-while-hidden",
        status: "running",
        invocationSource: "assignment",
        triggerDetail: null,
        startedAt: "2026-08-01T10:05:00.000Z",
        finishedAt: null,
        createdAt: "2026-08-01T10:05:00.000Z",
        agentId: AGENT.id,
        agentName: AGENT.name,
        adapterType: "claude_local",
        issueId: BASE_ISSUE.id,
      },
    ]);
    requests.length = 0;

    await act(async () => {
      root.render(renderPage());
    });
    await settleUi(6);

    expect(
      requests.filter((r) => r.includes(`/issues/${ISSUE_KEY}/live-runs`) || r.includes(`/issues/${ISSUE_UUID}/live-runs`)),
    ).toHaveLength(1);
  });

  it("fetches fresh live-runs when a preloaded running run finished in newer company live-runs, and skips duplicate idle plugin-chat-embeds refetch for 12s-aged cache", async () => {
    liveState.connected = true;
    liveState.issuesByRef.set(ISSUE_KEY, BASE_ISSUE);
    liveState.issuesByRef.set(ISSUE_UUID, BASE_ISSUE);
    seedEmptyBootstrap(ISSUE_KEY, BASE_ISSUE, Date.now() - 12_000, {
      liveRuns: [
        {
          id: "run-finished-while-hidden",
          status: "running",
          invocationSource: "assignment",
          triggerDetail: null,
          startedAt: "2026-08-01T10:00:00.000Z",
          finishedAt: null,
          createdAt: "2026-08-01T10:00:00.000Z",
          agentId: AGENT.id,
          agentName: AGENT.name,
          adapterType: "claude_local",
          issueId: BASE_ISSUE.id,
        },
      ],
    });
    // Newer company live-runs snapshot is now empty (the preloaded run finished while hidden).
    client.setQueryData(queryKeys.liveRuns(COMPANY_ID), [], { updatedAt: Date.now() - 2_000 });
    requests.length = 0;

    await act(async () => { root.render(renderPage()); });
    await settleUi(6);
    expect(
      requests.filter((r) => r.includes(`/issues/${ISSUE_KEY}/live-runs`) || r.includes(`/issues/${ISSUE_UUID}/live-runs`)),
    ).toHaveLength(1);

    // Unmount and verify idle initial socket open with a 12s-aged plugin-chat-embeds cache (within 15s staleTime) fires 0 embeds refetches
    await act(async () => { root.render(null); });
    liveState.connected = false;
    seedEmptyBootstrap(ISSUE_KEY, BASE_ISSUE, Date.now() - 12_000);
    client.setQueryData(queryKeys.pluginChatEmbeds.list(ISSUE_UUID), [], { updatedAt: Date.now() - 12_000 });
    requests.length = 0;
    await act(async () => { root.render(renderPage()); });
    await settleUi(6);
    liveState.connected = true;
    await act(async () => { root.render(renderPage()); });
    await settleUi(6);
    expect(requests.filter((r) => r.includes(`/issues/${ISSUE_UUID}/plugin-chat-embeds`))).toEqual([]);
  });

  function restoreQuestion(issue: Issue) {
    const options = { storage: window.localStorage, eventTarget: null, buildId: "test-build", debounceMs: 100_000 };
    const writer = startPersistedQueryCache(client, options);
    try {
      const userId = "user-1";
      client.setQueryData(queryKeys.auth.session, { session: { id: "s1", userId }, user: { id: userId, name: "User", email: "user@example.test", image: null } });
      client.setQueryData(queryKeys.companies.list(userId), { companies: [{ id: COMPANY_ID, name: "Acme", issuePrefix: "ACME" }], unauthorized: false });
      client.setQueryData([...queryKeys.access.currentBoardAccess, userId], { userId, companyIds: [COMPANY_ID], isInstanceAdmin: false });
      seedEmptyBootstrap(ISSUE_KEY, issue);
      for (const ref of [ISSUE_KEY, ISSUE_UUID]) client.setQueryData(queryKeys.issues.interactions(ref), liveState.interactions);
      recordTaskOpen(client, issue);
      writer.flush();
    } finally {
      writer.dispose();
      client.clear();
    }
    const connectivity = createConnectivityStore({ browserOnline: true });
    client = createAppQueryClient({ connectivity }, { defaultOptions: { queries: { staleTime: 30_000 } } });
    const restored = startPersistedQueryCache(client, options);
    disposeSavedCache = () => { restored.dispose(); connectivity.dispose(); };
    expect(isRestoredSavedRead(client, queryKeys.issues.liveRuns(ISSUE_KEY))).toBe(true);
  }

  function taskEvents() {
    const subscribers = new Set<(event: LiveEvent) => void>();
    const subscription = {
      companyId: COMPANY_ID,
      subscribe(handler: (event: LiveEvent) => void) {
        subscribers.add(handler);
        return () => { subscribers.delete(handler); };
      },
    };
    const gate = { cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() };
    let id = 0;
    const emit = (type: LiveEvent["type"], payload: LiveEvent["payload"]) => {
      const event = { id: ++id, companyId: COMPANY_ID, type, createdAt: new Date().toISOString(), payload };
      __liveUpdatesTestUtils.handleLiveEvent(client, COMPANY_ID, `/ACME/issues/${ISSUE_KEY}`, event, () => null,
        gate, { userId: "user-1", agentId: null });
      __liveUpdatesTestUtils.dispatchLiveEventToSubscribers(subscribers, COMPANY_ID, event);
    };
    return { subscription, emit };
  }

  it.each([
    { scenario: "loaded task", received: true },
    { scenario: "loaded task", received: false },
    { scenario: "pending first read", received: false },
    { scenario: "pickup during refresh", received: false },
    { scenario: "saved question", received: true },
    { scenario: "saved question", received: false },
  ])("refreshes Duet pickup after answering and when the agent becomes free ($scenario, event received: $received)", async ({ scenario, received }) => {
    await import("@/components/task-chat/TaskChatInteractionCard");
    const prompt = vi.spyOn(duetPrompts, "duetPickupPrompt");
    const { subscription, emit } = taskEvents();
    liveState.agent = { ...AGENT, adapterType: "paperclip_runner", adapterConfig: { provider: "claude_duet" } };
    liveState.issue = { ...BASE_ISSUE, status: "in_review", completedAt: null };
    liveState.recentRuns = [{ ...liveState.recentRuns[0], status: "succeeded", adapterType: "paperclip_runner",
      runtimeMode: "native", execution: { phase: "waiting_for_answer", label: "Waiting for answer" } }];
    const question = {
      id: "question-1", companyId: COMPANY_ID, issueId: ISSUE_UUID, kind: "ask_user_questions", status: "pending",
      sourceRunId: RUN_ID, continuationPolicy: "wake_assignee", createdByAgentId: AGENT.id,
      createdAt: "2026-08-01T10:02:00.000Z", updatedAt: "2026-08-01T10:02:00.000Z",
      payload: { version: 1, questions: [{ id: "path", prompt: "Which path?", required: true, selectionMode: "single",
        options: [{ id: "upgrade", label: "Upgrade" }, { id: "defer", label: "Defer" }] }] },
    };
    liveState.interactions = [question];
    let finishFirstRead: (() => void) | undefined;
    let finishRefresh: (() => void) | undefined;
    const pendingFirstRead = scenario === "pending first read" || scenario === "pickup during refresh";
    const other = queryKeys.issues.liveRuns("ACME-99");
    if (scenario === "saved question") {
      restoreQuestion(liveState.issue);
      liveState.holdBootstrap = new Promise<void>(resolve => { finishFirstRead = resolve; });
      client.setQueryData(other, [{ id: "other-run" }]);
    } else if (pendingFirstRead) {
      vi.useFakeTimers();
      liveState.firstLiveRuns = new Promise(resolve => { finishFirstRead = () => resolve([]); });
    }
    const otherBefore = client.getQueryState(other);
    const turn = { id: "44444444-4444-4444-8444-444444444444", issueId: ISSUE_UUID, agentId: AGENT.id, triggeringChatInputId: question.id,
      adapterType: "paperclip_runner", runtimeMode: "native", status: "queued", createdAt: "2026-08-01T10:03:00.000Z", startedAt: null };
    const pickup = { phase: "queued", label: "Waiting for Claude Duet pickup", manualPickup: "claude_duet", canStop: true };
    const waiting = "This turn is 1 of 1 in line. When the current work finishes, ask Claude Duet to collect this turn.";
    const ready = "Ask Claude Duet to collect this turn from Paperclip.";
    liveState.respond = () => {
      const answered = { ...question, status: "answered", resolvedByUserId: "user-1", resolvedAt: turn.createdAt,
        result: { version: 1, answers: [{ questionId: "path", optionIds: ["defer"] }] } };
      liveState.interactions = [answered];
      liveState.liveRuns = [{ ...turn, execution: { ...pickup, cause: "agent_at_capacity", nextAction: waiting,
        agentQueue: { agentId: AGENT.id, agentName: AGENT.name, position: 1, queuedCount: 1, runningCount: 1,
          maxConcurrentRuns: 1, concurrencyConfigurable: false } } }];
      liveState.firstLiveRuns = null;
      if (scenario === "pickup during refresh") {
        const waitingRuns = liveState.liveRuns;
        liveState.firstLiveRuns = new Promise(resolve => { finishRefresh = () => resolve(waitingRuns); });
      }
      if (received) emit("heartbeat.run.queued", { agentId: AGENT.id, runId: turn.id });
      return answered;
    };
    await act(async () => {
      root.render(<LiveEventSubscriptionContext.Provider value={subscription}>{renderPage()}</LiveEventSubscriptionContext.Provider>);
    });
    if (pendingFirstRead) {
      await act(async () => vi.advanceTimersByTimeAsync(100));
      await act(async () => vi.advanceTimersByTimeAsync(15_001));
      vi.useRealTimers();
    }
    const prompts = () => container.querySelectorAll('button[aria-label="Copy pickup prompt"]');
    const defer = () => [...container.querySelectorAll<HTMLElement>('[role="radio"], [role="checkbox"]')].find(el => el.textContent?.includes("Defer"));
    await vi.waitFor(async () => {
      await settleUi(2);
      expect(defer()).toBeDefined();
    }, { timeout: 10_000 });
    expect(prompts()).toHaveLength(0);
    if (finishFirstRead) {
      expect(client.getQueryState(queryKeys.issues.liveRuns(ISSUE_KEY))).toMatchObject({
        data: scenario === "saved question" ? [] : undefined, fetchStatus: "fetching",
      });
    }
    await act(async () => defer()!.click());
    await act(async () => [...container.querySelectorAll("button")].find(el => el.textContent?.trim() === "Submit answers")!.click());
    await settleUi();
    expect(liveState.interactions[0]?.status).toBe("answered");
    const progress = { issueId: ISSUE_UUID, agentId: AGENT.id, runId: turn.id, executionProjectionChanged: true };
    if (scenario === "pickup during refresh") {
      expect(client.getQueryState(queryKeys.issues.liveRuns(ISSUE_KEY))?.fetchStatus).toBe("fetching");
      liveState.liveRuns = [{ ...turn, execution: { phase: "queued", label: "Queued" } }];
      liveState.firstLiveRuns = null;
      await act(async () => emit("heartbeat.run.progress", progress));
      await settleUi();
      await act(async () => { finishFirstRead!(); finishRefresh!(); });
      await settleUi();
      expect(prompts()).toHaveLength(0);
      expect(client.getQueryData(queryKeys.issues.liveRuns(ISSUE_KEY))).toEqual(liveState.liveRuns);
      return;
    }
    if (finishFirstRead) {
      if (scenario === "pending first read") {
        expect(abortedRequests.some(request => request.endsWith("/live-runs"))).toBe(true);
      }
      expect(prompts()).toHaveLength(1);
      await act(async () => finishFirstRead?.());
      await settleUi();
    }
    expect(prompts()).toHaveLength(1);
    if (scenario === "saved question") {
      expect(requests.filter(request => request.includes("/issues/chat-bootstrap"))).toHaveLength(1);
      expect(requests.filter(request => /\/issues\/[^/]+\/live-runs$/.test(request))).toEqual([`GET /api/issues/${ISSUE_KEY}/live-runs`]);
      expect(client.getQueryState(other)).toEqual(otherBefore);
    }
    expect(container.textContent).toContain(waiting);
    const finished = { issueId: "other-task", runId: "other-run", status: "succeeded" };
    liveState.liveRuns = [{ ...turn, execution: { ...pickup, cause: "manual_pickup", nextAction: ready } }];
    await act(async () => emit("heartbeat.run.status", { ...finished, agentId: "other-agent" }));
    await settleUi();
    expect(container.textContent).toContain(waiting);
    await act(async () => emit("heartbeat.run.status", { ...finished, agentId: AGENT.id }));
    await settleUi();
    expect(container.textContent).toContain(ready);
    expect(container.textContent).not.toContain("1 of 1 in line");
    expect(prompts()).toHaveLength(1);
    expect(prompt).toHaveBeenLastCalledWith(AGENT.id, turn.id);
    expect(prompt).not.toHaveBeenCalledWith(AGENT.id, RUN_ID);
    const instructions = prompt.mock.results.at(-1)?.value;
    expect(instructions).toContain(`paperclip_duet_pick_up with runId ${turn.id}`);
    expect(instructions).toContain("wait for that work to finish");
    expect(instructions).toContain("its own pickup prompt");
    expect(instructions).not.toContain(RUN_ID);

    liveState.liveRuns = [{ ...turn, execution: { phase: "queued", label: "Queued" } }];
    await act(async () => emit("heartbeat.run.progress", progress));
    await settleUi();
    expect(prompts()).toHaveLength(0);
    liveState.liveRuns = [{ ...turn, status: "running", startedAt: turn.createdAt, execution: {
      ...pickup, phase: "waiting_for_provider", label: "Waiting for Claude Duet",
      manualPickupExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      nextAction: "Ask Claude Duet to read and accept the current Paperclip assignment.",
    } }];
    await act(async () => emit("heartbeat.run.progress", progress));
    await settleUi();
    expect(prompts()).toHaveLength(1);
    expect(prompt).toHaveBeenLastCalledWith(AGENT.id, turn.id);
    expect(container.textContent).toContain("read and accept the current Paperclip assignment");
  }, 20_000);

  // The page reads the queue once and does not poll an empty one while connected, so the response itself must refresh it.
  it.each(["Approve", "Decline"])("offers Interrupt as soon as a response (%s) waits behind the running turn", async action => {
    const agent = { ...AGENT, adapterType: "paperclip_runner" };
    liveState.issue = { ...BASE_ISSUE, status: "in_progress", completedAt: null };
    liveState.liveRuns = [{ id: RUN_ID, status: "running", agentId: agent.id, adapterType: "paperclip_runner", runtimeMode: "native", createdAt: "2026-08-01T10:00:00.000Z", startedAt: "2026-08-01T10:00:01.000Z" }];
    liveState.recentRuns = [{ runId: RUN_ID, status: "running", agentId: agent.id, adapterType: "paperclip_runner", runtimeMode: "native", createdAt: "2026-08-01T10:00:00.000Z", startedAt: "2026-08-01T10:00:01.000Z" }];
    liveState.interactions = [{ id: "approval-1", companyId: COMPANY_ID, issueId: ISSUE_UUID, kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee", createdByUserId: "user-1", createdByAgentId: null,
      title: "Approve the simpler layout", summary: null, payload: { version: 1, prompt: "Use the simpler layout?", acceptLabel: "Approve", rejectLabel: "Decline" }, result: null, createdAt: "2026-08-01T10:02:00.000Z", updatedAt: "2026-08-01T10:02:00.000Z" }];
    await act(async () => { root.render(renderPage()); });
    await settleUi(10);
    expect(requests.filter(r => r.includes("/queued-comments"))).toHaveLength(1);
    expect(container.querySelector('[data-testid^="task-chat-queued-interrupt-"]')).toBeNull();
    const button = () => [...container.querySelectorAll<HTMLButtonElement>('[data-testid="task-chat-composer-takeover"] button')].find(row => row.textContent?.trim() === action);
    for (let tries = 0; !button() && tries < 400; tries += 1) await settleUi(2);
    await act(async () => button()!.click());
    await settleUi(10);
    expect(liveState.queue).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-interrupt-approval-1"]')?.disabled).toBe(false);
  }, 20_000);
});
