// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval, HeartbeatRun, InboxDismissal, Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import * as inboxLib from "@/lib/inbox";
import * as liveInvalidationPolicy from "@/lib/live-invalidation-policy";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { createPageLoadRecorder, type PageLoadMeasurement } from "@/lib/browser-tracing/page-load-recorder";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
import { Inbox } from "./Inbox";
import { CoordinatorTasks } from "./CoordinatorTasks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  compact: vi.fn(),
  inboxMine: vi.fn(),
  approvals: vi.fn(),
  joinRequests: vi.fn(),
  agents: vi.fn(),
  projects: vi.fn(),
  directory: vi.fn(),
  labels: vi.fn(),
  dismissals: vi.fn(),
  experimentalSettings: vi.fn(),
  attentionSummary: vi.fn(),
  liveRuns: vi.fn(),
}));
const route = vi.hoisted(() => ({
  params: new URLSearchParams("view=mine"),
  pathname: "/issues",
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listCompact: api.compact,
    inboxMine: api.inboxMine,
    list: vi.fn(async () => []),
    listLabels: api.labels,
    archiveFromInbox: vi.fn(),
  },
}));
vi.mock("@/api/approvals", () => ({ approvalsApi: { list: api.approvals } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: api.agents } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: api.projects } }));
vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: api.directory,
    listJoinRequests: api.joinRequests,
  },
}));
vi.mock("@/api/inboxDismissals", () => ({ inboxDismissalsApi: { list: api.dismissals } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: api.experimentalSettings } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { list: vi.fn(async () => []), liveRunsForCompany: api.liveRuns } }));
vi.mock("@/api/attention", () => ({ attentionApi: { summary: api.attentionSummary, taskIndex: vi.fn(async () => ({ taskIds: [] })) } }));
vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/usePreloadTaskChats", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/usePreloadTaskChats")>(),
  usePreloadTaskChats: () => {},
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "user-1", loaded: true }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: true }) }));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => false }));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useUpdateIssueMutation", () => ({ useUpdateIssueMutation: () => ({ mutate: vi.fn() }) }));
vi.mock("@/hooks/useTaskCancellation", () => ({ useTaskCancellation: () => vi.fn(), TaskCancellationDismissedError: class extends Error {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({ useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }) }));
vi.mock("@/hooks/useSharedPolling", () => ({ useSharedPollingQuery: () => ({ enabled: false }), usePublishSharedQueryData: () => {} }));
vi.mock("@/lib/router", () => ({
  useSearchParams: () => [route.params, vi.fn()],
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: route.pathname, search: `?${route.params}`, hash: "" }),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/TaskList", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/TaskList")>(),
  TaskList: ({ items }: { items: { issue: Issue }[] }) => (
    <div>{items.map(({ issue }) => <span data-task key={issue.id}>{issue.title}</span>)}</div>
  ),
}));
vi.mock("@/components/TaskListToolbar", () => ({ TaskListToolbar: () => null }));
vi.mock("@/components/TruncatedText", () => ({ TruncatedTextMarqueeProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/ui/flyout", () => ({ FlyoutAppearanceProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/IssueRow", () => ({
  IssueRow: ({ issue }: { issue: Issue }) => <span data-task>{issue.title}</span>,
  InboxArchiveButton: () => null,
}));
vi.mock("@/components/QueryView", () => ({
  useQueryView: (query: { data?: unknown; error?: unknown; refetch: unknown }) => ({
    kind: query.error ? "error" : query.data ? "ready" : "loading",
    error: query.error,
    retry: query.refetch,
  }),
}));

function PendingSidebarQueries() {
  // Simulates slow off-list sidebar/enrichment reads (e.g. 2-3s attention/summary
  // and post-reveal view=rows) that previously held ready_signal="idle" open.
  useQuery({ queryKey: [...queryKeys.attention("company-1"), "user-1", "summary"], queryFn: api.attentionSummary });
  useQuery({ queryKey: [...queryKeys.issues.list("company-1"), "visible-row-details", ["task-1"]], queryFn: () => new Promise<never>(() => {}) });
  return null;
}

describe("Issues / Inbox page-load content readiness gates", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  let createIssue: typeof import("../../storybook/fixtures/paperclipData").createIssue;

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    resetPageContentGatesForTest();
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    ({ createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>("../../storybook/fixtures/paperclipData"));
    route.params = new URLSearchParams("view=mine");
    route.pathname = "/issues";
    // Keep optional metadata and sidebar queries intentionally unresolved to prove
    // they do not block initial reveal or the page.load content gate.
    const never = () => new Promise<never>(() => {});
    api.agents.mockImplementation(never);
    api.projects.mockImplementation(never);
    api.directory.mockImplementation(never);
    api.labels.mockImplementation(never);
    api.dismissals.mockImplementation(never);
    api.experimentalSettings.mockImplementation(never);
    api.attentionSummary.mockImplementation(never);
    api.liveRuns.mockImplementation(never);
    api.approvals.mockResolvedValue([]);
    api.joinRequests.mockResolvedValue([]);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" }, session: { userId: "user-1" } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    resetPageContentGatesForTest();
    vi.unstubAllGlobals();
  });

  function startRecorder(nowMs: () => number) {
    let frames: Array<() => void> = [];
    const ended: PageLoadMeasurement[] = [];
    const recorder = createPageLoadRecorder({
      now: nowMs,
      requestFrame: (cb) => frames.push(cb),
      cancelFrame: () => { frames = []; },
      setTimer: () => 0,
      clearTimer: () => {},
      isDocumentHidden: () => false,
      // Always reports pending primary data because attention/summary + view=rows are still in flight.
      hasPendingPrimaryData: () => true,
      readGates: readPageContentGates,
    });
    recorder.attachSink({ begin: () => {}, end: (measurement) => ended.push(measurement) });
    const flushFrames = (count = 3) => {
      for (let i = 0; i < count; i++) {
        const due = frames;
        frames = [];
        for (const cb of due) cb();
      }
    };
    return { recorder, ended, flushFrames };
  }

  it("reveals Inbox Mine rows and finishes page.load via readySignal=content while attention/summary, projects, agents, settings, dismissals, and row details stay pending", async () => {
    let now = 100;
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const task = createIssue({ id: "task-1", companyId: "company-1", title: "Ready mine task", parentId: null });
    api.inboxMine.mockResolvedValue({
      userId: "user-1",
      issues: [task],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    });

    const { recorder, ended, flushFrames } = startRecorder(() => now);
    recorder.begin({ routeTemplate: "/:companyPrefix/issues", loadType: "hard", startTime: 0 });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PendingSidebarQueries />
          <Inbox tab="mine" surfaceLabel="Tasks" />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.querySelectorAll("[data-task]")).toHaveLength(1));

    // Advance the two paint frames that usePageContentReady waits before stamping paintedAt.
    now = 480;
    while (rafQueue.length > 0) {
      const next = rafQueue.splice(0);
      for (const cb of next) cb(now);
    }
    flushFrames(3);

    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      outcome: "ready",
      readySignal: "content",
      routeTemplate: "/:companyPrefix/issues",
    });
    expect(readPageContentGates().contentCount).toBe(1);
    expect(readPageContentGates().pendingContentCount).toBe(0);
  });

  it("finishes CoordinatorTasks page.load via readySignal=content while sidebar attention/summary and auxiliary metadata stay pending", async () => {
    let now = 100;
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    route.params = new URLSearchParams("view=all");
    const task = createIssue({ id: "task-2", companyId: "company-1", title: "Coordinator task" });
    api.compact.mockResolvedValue([task]);

    const { recorder, ended, flushFrames } = startRecorder(() => now);
    recorder.begin({ routeTemplate: "/:companyPrefix/issues", loadType: "hard", startTime: 0 });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PendingSidebarQueries />
          <CoordinatorTasks />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.querySelectorAll("[data-task]")).toHaveLength(1));

    now = 520;
    while (rafQueue.length > 0) {
      const next = rafQueue.splice(0);
      for (const cb of next) cb(now);
    }
    flushFrames(3);

    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      outcome: "ready",
      readySignal: "content",
      routeTemplate: "/:companyPrefix/issues",
    });
  });

  it("keeps Inbox Mine candidate approval and failed-run filtering linear over large non-empty collections", async () => {
    let now = 100;
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    // Realistic large collections (hundreds of tasks, historical/pending approvals,
    // failed runs, and dismissals) with a deterministic counter that throws if work
    // goes quadratic or recomputes on an unrelated re-render.
    const approvalCount = 300;
    const runCount = 200;
    const taskCount = 150;
    const tasks = Array.from({ length: taskCount }, (_, index) => createIssue({
      id: `large-task-${index}`,
      companyId: "company-1",
      title: `Large task ${index}`,
      parentId: null,
    }));
    const approvals = Array.from({ length: approvalCount }, (_, index) => ({
      id: `approval-${index}`,
      companyId: "company-1",
      type: "hire_agent",
      status: index < 20 ? "pending" : "approved",
      requestedByUserId: index < 30 ? "user-1" : "other-user",
      requestedByAgentId: `agent-${index % runCount}`,
      decidedByUserId: null,
      payload: { name: `Approval ${index}` },
      createdAt: new Date(1_700_000_000_000 + index * 1_000),
      updatedAt: new Date(1_700_000_000_000 + index * 1_000),
    })) as unknown as Approval[];
    const failureRuns = Array.from({ length: runCount }, (_, index) => ({
      id: `run-${index}`,
      companyId: "company-1",
      agentId: `agent-${index}`,
      status: "failed",
      issueId: null,
      contextSnapshot: { issueId: `large-task-${index % taskCount}` },
      invocationSource: "assignment",
      triggerDetail: null,
      error: "boom",
      createdAt: new Date(1_700_000_000_000 + index * 1_000),
      startedAt: new Date(1_700_000_000_000 + index * 1_000),
      finishedAt: new Date(1_700_000_001_000 + index * 1_000),
    })) as unknown as HeartbeatRun[];
    const dismissals = Array.from({ length: 220 }, (_, index) => ({
      id: `dismiss-${index}`,
      companyId: "company-1",
      userId: "user-1",
      itemKey: index < 15 ? `approval:approval-${index}` : `run:run-${index - 15}`,
      dismissedAt: new Date(1_700_000_500_000),
    })) as unknown as InboxDismissal[];
    const agents = Array.from({ length: runCount }, (_, index) => ({
      id: `agent-${index}`,
      companyId: "company-1",
      name: `Agent ${index}`,
      status: "idle",
    }));

    api.inboxMine.mockResolvedValue({
      userId: "user-1",
      issues: tasks,
      contextIssues: [],
      failureRuns,
      failureIssueIds: tasks.map((task) => task.id),
    });
    api.approvals.mockResolvedValue(approvals);
    api.dismissals.mockResolvedValue(dismissals);
    api.agents.mockResolvedValue(agents);

    const WORK_LIMIT = 2_500;
    let runIdLookups = 0;
    let dismissalChecks = 0;
    const realReadRunIssueId = liveInvalidationPolicy.readHeartbeatRunIssueId;
    const realIsDismissed = inboxLib.isInboxEntityDismissed;
    const readRunSpy = vi.spyOn(liveInvalidationPolicy, "readHeartbeatRunIssueId").mockImplementation((run) => {
      if (++runIdLookups + dismissalChecks > WORK_LIMIT) {
        throw new Error(`Exceeded linear work limit (${WORK_LIMIT})`);
      }
      return realReadRunIssueId(run);
    });
    const dismissedSpy = vi.spyOn(inboxLib, "isInboxEntityDismissed").mockImplementation((map, key, ts) => {
      if (runIdLookups + ++dismissalChecks > WORK_LIMIT) {
        throw new Error(`Exceeded linear work limit (${WORK_LIMIT})`);
      }
      return realIsDismissed(map, key, ts);
    });

    try {
      const { recorder, ended, flushFrames } = startRecorder(() => now);
      recorder.begin({ routeTemplate: "/:companyPrefix/issues", loadType: "hard", startTime: 0 });

      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <PendingSidebarQueries />
            <Inbox tab="mine" surfaceLabel="Tasks" />
          </QueryClientProvider>,
        );
      });

      await vi.waitFor(() => expect(container.querySelectorAll("[data-task]")).toHaveLength(taskCount));

      now = 540;
      while (rafQueue.length > 0) {
        const next = rafQueue.splice(0);
        for (const cb of next) cb(now);
      }
      flushFrames(3);

      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ outcome: "ready", readySignal: "content" });
      expect(runIdLookups).toBeGreaterThan(0);
      expect(dismissalChecks).toBeGreaterThan(0);
      expect(runIdLookups + dismissalChecks).toBeLessThan(WORK_LIMIT);

      // An unrelated re-render with unchanged query data must reuse the memos.
      const lookupsAfterInitial = runIdLookups;
      const checksAfterInitial = dismissalChecks;
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <PendingSidebarQueries />
            <Inbox tab="mine" surfaceLabel="Tasks" toolbarContext={<span>stable</span>} />
          </QueryClientProvider>,
        );
      });
      expect(runIdLookups).toBe(lookupsAfterInitial);
      expect(dismissalChecks).toBe(checksAfterInitial);
    } finally {
      readRunSpy.mockRestore();
      dismissedSpy.mockRestore();
    }
  });

  async function renderEverything(approvals: Approval[], savedFilters: Record<string, unknown>, dismissals: InboxDismissal[] = []) {
    route.params = new URLSearchParams("view=everything");
    localStorage.setItem("paperclip:inbox:filters:company-1", JSON.stringify(savedFilters));
    const now = new Date();
    api.compact.mockResolvedValue([createIssue({
      id: "task-1", companyId: "company-1", title: "Matching task", status: "todo",
      projectId: "project-1", assigneeAgentId: null, assigneeUserId: "user-1",
      updatedAt: now, lastActivityAt: now,
    })]);
    api.approvals.mockResolvedValue(approvals);
    api.agents.mockResolvedValue([]);
    api.projects.mockResolvedValue([]);
    api.directory.mockResolvedValue([]);
    api.labels.mockResolvedValue([]);
    api.dismissals.mockResolvedValue(dismissals);
    api.experimentalSettings.mockResolvedValue({});
    api.liveRuns.mockResolvedValue([]);
    await act(async () => {
      root.render(<QueryClientProvider client={client}><Inbox tab="all" surfaceLabel="Tasks" /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Matching task"));
  }

  it.each([
    { name: "Last 24 hours", filters: { updatedWithin: "24h" }, recentVisible: true },
    { name: "project", filters: { projects: ["project-1"] }, recentVisible: false },
    { name: "task status", filters: { statuses: ["todo"] }, recentVisible: false },
    { name: "assignee", filters: { assignees: ["__me"] }, recentVisible: false },
  ])("applies the $name filter to approval rows in Everything", async ({ filters, recentVisible }) => {
    const now = new Date();
    const old = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const decision = (id: string, name: string, updatedAt: Date): Approval => ({
      id, companyId: "company-1", type: "hire_agent", status: "pending", payload: { name },
      requestedByAgentId: null, requestedByUserId: null, decidedByUserId: null,
      decidedAt: null, decisionNote: null, createdAt: updatedAt, updatedAt,
    });
    await renderEverything([
      decision("old", "Old decision", old), decision("recent", "Current decision", now),
    ], { allApprovalFilter: "actionable", issueFilters: filters });
    expect(container.textContent).not.toContain("Old decision");
    expect(container.textContent?.includes("Current decision")).toBe(recentVisible);
  });

  it.each(["actionable", "all", "resolved"])("honors dismissal and explicit history with saved approval filter %s", async (filter) => {
    const now = new Date();
    const decision = (id: string, name: string, status: Approval["status"]): Approval => ({
      id, companyId: "company-1", type: "hire_agent", status, payload: { name },
      requestedByAgentId: null, requestedByUserId: "user-1", decidedByUserId: "user-1",
      decidedAt: null, decisionNote: null, createdAt: now, updatedAt: now,
    });
    const dismissals = ["handled", "dismissed"].map((id): InboxDismissal => ({
      id, companyId: "company-1", userId: "user-1", itemKey: `approval:${id}`,
      dismissedAt: now, createdAt: now, updatedAt: now, fingerprint: null,
      kind: "dismiss", snoozedUntil: null,
    }));
    await renderEverything([
      decision("handled", "Handled decision", "approved"),
      decision("dismissed", "Dismissed decision", "pending"),
      decision("open", "Open decision", "pending"),
    ], { allApprovalFilter: filter }, dismissals);
    expect(container.textContent?.includes("Handled decision")).toBe(filter === "resolved");
    expect(container.textContent?.includes("Open decision")).toBe(filter !== "resolved");
    expect(container.textContent).not.toContain("Dismissed decision");
  });

  it("keeps attention summary enabled for navigation badge on /decisions/queues/:key while disabling it on /decisions and /issues?view=needs_attention", async () => {
    api.attentionSummary.mockResolvedValue({ deskBadgeCount: 7, generatedAt: "2026-12-05T00:00:00.000Z" });
    function BadgeHarness() {
      const count = useCoordinatorAttentionCount("company-1", true);
      return <span data-badge>{count}</span>;
    }

    // On a decision queue page, summary stays enabled so the sidebar badge stays live.
    route.pathname = "/DEMO/decisions/queues/ops";
    route.params = new URLSearchParams();
    await act(async () => {
      root.render(<QueryClientProvider client={client}><BadgeHarness /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.querySelector("[data-badge]")?.textContent).toBe("7"));
    expect(api.attentionSummary).toHaveBeenCalledTimes(1);

    // On /decisions and /issues?view=needs_attention, summary stays disabled (page owns shared feed/index).
    api.attentionSummary.mockClear();
    client.clear();
    route.pathname = "/DEMO/decisions";
    route.params = new URLSearchParams();
    await act(async () => {
      root.render(<QueryClientProvider client={client}><BadgeHarness /></QueryClientProvider>);
    });
    expect(api.attentionSummary).not.toHaveBeenCalled();

    route.pathname = "/DEMO/issues";
    route.params = new URLSearchParams("view=needs_attention");
    await act(async () => {
      root.render(<QueryClientProvider client={client}><BadgeHarness /></QueryClientProvider>);
    });
    expect(api.attentionSummary).not.toHaveBeenCalled();
  });
});
