// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityEvent, Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { DialogProvider } from "../context/DialogContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { resetIssueChatBootstrapsForTest } from "@/lib/issue-chat-bootstrap";
import {
  fetchIssueActivity,
  getIssueActivityQueryOptions,
  invalidateIssueActivity,
  ISSUE_ACTIVITY_STALE_TIME_MS,
} from "@/lib/issue-detail-activity-query";
import { __liveUpdatesTestUtils } from "../context/LiveUpdatesProvider";
import { IssueDetail } from "./IssueDetail";

const { CompanyLiveConnectionContext, handleLiveEvent } = __liveUpdatesTestUtils;

const COMPANY_ID = "company-1";
const ISSUE_UUID = "11111111-1111-4111-8111-111111111111";
const PARENT_UUID = "22222222-2222-4222-8222-222222222222";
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
  parentId: PARENT_UUID,
  title: "Deduplicate activity and cache sub-issue lists",
  description: "Verify activity and sub-issue request dedupe.",
  status: "in_progress",
  priority: "medium",
  reviewPolicy: null,
  assigneeAgentId: null,
  assigneeUserId: "user-1",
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
};

const ACTIVITY_EVENTS: ActivityEvent[] = [
  {
    id: "act-1",
    companyId: COMPANY_ID,
    actorType: "user",
    actorId: "user-1",
    action: "issue.updated",
    entityType: "issue",
    entityId: ISSUE_UUID,
    agentId: null,
    runId: null,
    details: { assigneeUserId: "user-1" },
    createdAt: new Date("2026-08-01T10:01:00Z"),
  },
];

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
      healthy: true,
      epoch: 1,
    }),
  };
});

vi.mock("../context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));

const uiMode = vi.hoisted(() => ({
  streamlined: false,
  classic: true,
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: uiMode.streamlined, loaded: true }),
}));

vi.mock("../hooks/useClassicTaskInterfaceEnabled", () => ({
  useClassicTaskInterfaceEnabled: () => ({ enabled: uiMode.classic, loaded: true }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true, userId: "user-1" }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: [], errorMessage: null, isLoading: false }),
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

function Providers({ client, initialEntry, children }: { client: QueryClient; initialEntry: string; children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <CompanyLiveConnectionContext.Provider value={COMPANY_ID}>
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

async function flushUi(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

describe("IssueDetail activity deduplication and sub-issue caching", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let requests: string[];
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    uiMode.streamlined = false;
    uiMode.classic = true;
    resetIssueChatBootstrapsForTest();
    window.localStorage.clear();
    window.sessionStorage.clear();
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

    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl, "http://localhost");
      const pathname = url.pathname;
      const fullPath = `${pathname}${url.search}`;
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push(`${method} ${fullPath}`);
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
        return json({
          items: [
            {
              ref: url.searchParams.get("ids") ?? ISSUE_KEY,
              issue: BASE_ISSUE,
              recentComments: { comments: [], totalCount: 0, hasEarlier: false, nextCursor: null },
              recentActivity: ACTIVITY_EVENTS,
              recentRuns: [],
              interactions: [],
              attachments: [],
              liveRuns: [],
              activeRun: null,
              commentInputFacts: [],
            },
          ],
        });
      }
      if (pathname === `/api/issues/${ISSUE_KEY}` || pathname === `/api/issues/${ISSUE_UUID}`) {
        return json(BASE_ISSUE);
      }
      if (pathname === `/api/issues/${ISSUE_KEY}/activity` || pathname === `/api/issues/${ISSUE_UUID}/activity`) {
        return json(ACTIVITY_EVENTS);
      }
      if (pathname === `/api/companies/${COMPANY_ID}/agents`) {
        return json([AGENT]);
      }
      if (pathname === `/api/companies/${COMPANY_ID}/users` || pathname === `/api/companies/${COMPANY_ID}/user-directory`) {
        return json({
          users: [
            {
              principalId: "user-1",
              user: { id: "user-1", name: "User", email: "user@example.test", image: null },
            },
          ],
        });
      }
      if (pathname === `/api/companies/${COMPANY_ID}/issues`) {
        return json([]);
      }
      if (pathname.endsWith("/comments")) {
        return json([]);
      }
      if (pathname.includes("/email")) {
        return json({ messages: [], publications: [] });
      }
      if (pathname.includes("/documents/")) {
        return json({ error: "Not found" }, 404);
      }
      if (pathname.endsWith("/runs") || pathname.endsWith("/live-runs") || pathname.endsWith("/approvals") || pathname.endsWith("/attachments") || pathname.endsWith("/documents") || pathname.endsWith("/interactions") || pathname.endsWith("/work-products")) {
        return json([]);
      }
      if (pathname.endsWith("/active-run")) {
        return json(null);
      }
      if (pathname.endsWith("/cost-summary")) {
        return json({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costCents: 0, runCount: 0 });
      }
      return json([]);
    });

    client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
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
    client.clear();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("deduplicates concurrent and sequential alias activity fetches and refreshes on WS invalidation", async () => {
    client.setQueryData(queryKeys.issues.detail(ISSUE_KEY), BASE_ISSUE);
    client.setQueryData(queryKeys.issues.detail(ISSUE_UUID), BASE_ISSUE);

    const [first, second] = await Promise.all([
      client.fetchQuery(getIssueActivityQueryOptions(client, ISSUE_KEY)),
      client.fetchQuery(getIssueActivityQueryOptions(client, ISSUE_UUID)),
    ]);

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    const fullActivityRequests = () =>
      requests.filter((r) => /^GET \/api\/issues\/[^/]+\/activity\?limit=100$/.test(r));
    expect(fullActivityRequests()).toHaveLength(1);

    const cachedAlias = await fetchIssueActivity(client, ISSUE_UUID);
    expect(cachedAlias).toHaveLength(1);
    expect(fullActivityRequests()).toHaveLength(1);

    await client.invalidateQueries({ queryKey: queryKeys.issues.activity(ISSUE_KEY) });
    await client.invalidateQueries({ queryKey: queryKeys.issues.activity(ISSUE_UUID) });
    await client.fetchQuery({
      ...getIssueActivityQueryOptions(client, ISSUE_KEY),
      staleTime: 0,
    });
    expect(fullActivityRequests()).toHaveLength(2);
    expect(ISSUE_ACTIVITY_STALE_TIME_MS).toBe(30_000);
  });

  it("keeps alias reuse bounded by the true fetch time across hops and deep-equal refetches", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-01T12:00:00.000Z"));
      client.setQueryData(queryKeys.issues.detail(ISSUE_KEY), BASE_ISSUE);
      client.setQueryData(queryKeys.issues.detail(ISSUE_UUID), BASE_ISSUE);
      const fullActivityRequests = () =>
        requests.filter((r) => /^GET \/api\/issues\/[^/]+\/activity\?limit=100$/.test(r));
      const read = async (ref: string) => {
        await client.fetchQuery(getIssueActivityQueryOptions(client, ref));
        await vi.advanceTimersByTimeAsync(0);
      };
      const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

      await read(ISSUE_UUID);
      expect(fullActivityRequests()).toHaveLength(1);
      await advance(31_000);
      await read(ISSUE_KEY);
      expect(fullActivityRequests()).toHaveLength(2);
      await advance(29_000);
      await read(ISSUE_UUID);
      expect(fullActivityRequests()).toHaveLength(2);
      expect(client.getQueryState(queryKeys.issues.activity(ISSUE_UUID))?.dataUpdatedAt).toBe(
        client.getQueryState(queryKeys.issues.activity(ISSUE_KEY))?.dataUpdatedAt,
      );
      await advance(2_000);
      await read(ISSUE_UUID);
      expect(fullActivityRequests()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not refetch an alias after a deep-equal refetch refreshed the origin", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-01T12:00:00.000Z"));
      client.setQueryData(queryKeys.issues.detail(ISSUE_KEY), BASE_ISSUE);
      client.setQueryData(queryKeys.issues.detail(ISSUE_UUID), BASE_ISSUE);
      const fullActivityRequests = () =>
        requests.filter((r) => /^GET \/api\/issues\/[^/]+\/activity\?limit=100$/.test(r));

      await client.fetchQuery(getIssueActivityQueryOptions(client, ISSUE_UUID));
      await vi.advanceTimersByTimeAsync(35_000);
      await client.fetchQuery(getIssueActivityQueryOptions(client, ISSUE_UUID));
      expect(fullActivityRequests()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5_000);
      await client.fetchQuery(getIssueActivityQueryOptions(client, ISSUE_KEY));
      expect(fullActivityRequests()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidates every cache ref so route-ref observers refresh after canonical invalidation", async () => {
    client.setQueryData(queryKeys.issues.detail(ISSUE_KEY), BASE_ISSUE);
    client.setQueryData(queryKeys.issues.detail(ISSUE_UUID), BASE_ISSUE);
    await client.fetchQuery(getIssueActivityQueryOptions(client, ISSUE_KEY));
    await client.fetchQuery(getIssueActivityQueryOptions(client, ISSUE_UUID));
    invalidateIssueActivity(client, [ISSUE_KEY, ISSUE_UUID]);
    expect(client.getQueryState(queryKeys.issues.activity(ISSUE_KEY))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.issues.activity(ISSUE_UUID))?.isInvalidated).toBe(true);
  });

  it("marks partial run totals and offers a retry when older runs fail to load", async () => {
    const run = (index: number) => ({
      runId: `run-${index}`,
      status: "succeeded",
      agentId: AGENT.id,
      adapterType: "claude_local",
      startedAt: "2026-08-01T10:00:00.000Z",
      finishedAt: "2026-08-01T10:01:00.000Z",
      createdAt: "2026-08-01T10:00:00.000Z",
      invocationSource: "assignment",
      usageJson: { inputTokens: 10, outputTokens: 5 },
      resultJson: null,
    });
    const defaultFetch = globalThis.fetch;
    let olderRunsAvailable = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString(), "http://localhost");
      if (!/\/issues\/[^/]+\/runs$/.test(url.pathname) || url.searchParams.get("limit") !== "100") {
        return defaultFetch(input, init);
      }
      if (!url.searchParams.has("before")) return Response.json(Array.from({ length: 100 }, (_, index) => run(index)));
      return olderRunsAvailable
        ? Response.json([run(100)])
        : Response.json({ error: "Unavailable" }, { status: 500 });
    });

    await act(async () => {
      root.render(
        <Providers client={client} initialEntry={`/ACME/issues/${ISSUE_KEY}`}>
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Providers>,
      );
    });
    await flushUi(12);
    const activityTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
      (button) => button.textContent?.trim() === "Activity",
    )!;
    await act(async () => {
      activityTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      activityTab.click();
    });
    await flushUi(8);

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Couldn’t load the full task history");
      expect(container.textContent).toContain("Latest 100 runs only");
    });
    expect(container.textContent).not.toContain("This task");

    olderRunsAvailable = true;
    const retry = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="alert"] button')).find(
      (button) => button.textContent?.trim() === "Retry",
    )!;
    await act(async () => {
      retry.click();
    });
    await flushUi(8);
    await vi.waitFor(() => expect(container.textContent).toContain("(101 runs)"));
    expect(container.textContent).toContain("This task");
    expect(container.textContent).not.toContain("Couldn’t load the full task history");
  });

  it("fires full activity at most once across panels and caches sub-issue lists until WS invalidation", async () => {
    const renderDetail = () => (
      <Providers client={client} initialEntry={`/ACME/issues/${ISSUE_KEY}`}>
        <Routes>
          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
        </Routes>
      </Providers>
    );

    await act(async () => {
      root.render(renderDetail());
    });
    await flushUi(12);

    const activityTabButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
      (btn) => btn.textContent?.trim() === "Activity",
    );
    expect(activityTabButton).toBeTruthy();
    await act(async () => {
      activityTabButton!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      activityTabButton!.click();
    });
    await flushUi(8);
    expect(activityTabButton!.getAttribute("data-state")).toBe("active");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Run ledger");
      expect(container.textContent).toContain("made You responsible for the task");
    });

    const fullActivityRequests = () =>
      requests.filter((r) => /^GET \/api\/issues\/[^/]+\/activity\?limit=100$/.test(r));
    const descendantRequests = () =>
      requests.filter((r) => r.includes(`descendantOf=${ISSUE_UUID}`));
    const createdFromRequests = () =>
      requests.filter((r) => r.includes(`createdFromIssueId=${ISSUE_UUID}`));
    const siblingRequests = () =>
      requests.filter((r) => r.includes(`parentId=${PARENT_UUID}`));

    expect(fullActivityRequests()).toHaveLength(1);
    expect(descendantRequests()).toHaveLength(1);
    expect(siblingRequests()).toHaveLength(1);
    expect(createdFromRequests()).toHaveLength(0);

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.issues.activity(ISSUE_UUID) });
    });
    await flushUi(8);
    expect(fullActivityRequests()).toHaveLength(2);

    const countsBeforeRemount = {
      activity: fullActivityRequests().length,
      descendants: descendantRequests().length,
      createdFrom: createdFromRequests().length,
      siblings: siblingRequests().length,
    };

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(renderDetail());
    });
    await flushUi(10);

    expect(fullActivityRequests()).toHaveLength(countsBeforeRemount.activity);
    expect(descendantRequests()).toHaveLength(countsBeforeRemount.descendants);
    expect(createdFromRequests()).toHaveLength(countsBeforeRemount.createdFrom);
    expect(siblingRequests()).toHaveLength(countsBeforeRemount.siblings);

    await act(async () => {
      handleLiveEvent(
        client,
        COMPANY_ID,
        `/ACME/issues/${ISSUE_KEY}`,
        {
          id: 1,
          companyId: COMPANY_ID,
          type: "activity.logged",
          createdAt: "2026-08-01T10:06:00.000Z",
          payload: {
            actorType: "user",
            actorId: "user-2",
            action: "issue.updated",
            entityType: "issue",
            entityId: ISSUE_UUID,
            details: { identifier: ISSUE_KEY },
          },
        },
        () => null,
        { cooldownHits: new Map(), suppressUntil: 0, observedRunOutcomes: new Set() },
        { userId: "user-1", agentId: null },
      );
    });
    await flushUi(8);

    expect(fullActivityRequests().length).toBeGreaterThan(countsBeforeRemount.activity);
    expect(descendantRequests().length).toBeGreaterThan(countsBeforeRemount.descendants);
    expect(siblingRequests().length).toBeGreaterThan(countsBeforeRemount.siblings);
  });

  it("caches created-from issue list across remounts and refreshes on WS invalidation", async () => {
    uiMode.streamlined = true;
    uiMode.classic = false;

    const renderDetail = () => (
      <Providers client={client} initialEntry={`/ACME/issues/${ISSUE_KEY}`}>
        <Routes>
          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
        </Routes>
      </Providers>
    );

    await act(async () => {
      root.render(renderDetail());
    });
    await flushUi(12);

    const createdFromRequests = () =>
      requests.filter((r) => r.includes(`createdFromIssueId=${ISSUE_UUID}`));

    expect(createdFromRequests()).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(renderDetail());
    });
    await flushUi(10);

    expect(createdFromRequests()).toHaveLength(1);

    await act(async () => {
      handleLiveEvent(
        client,
        COMPANY_ID,
        `/ACME/issues/${ISSUE_KEY}`,
        {
          id: 2,
          companyId: COMPANY_ID,
          type: "activity.logged",
          createdAt: "2026-08-01T10:07:00.000Z",
          payload: {
            actorType: "user",
            actorId: "user-2",
            action: "issue.updated",
            entityType: "issue",
            entityId: ISSUE_UUID,
            details: { identifier: ISSUE_KEY },
          },
        },
        () => null,
        { cooldownHits: new Map(), suppressUntil: 0, observedRunOutcomes: new Set() },
        { userId: "user-1", agentId: null },
      );
    });
    await flushUi(8);

    expect(createdFromRequests()).toHaveLength(2);
  });
});
