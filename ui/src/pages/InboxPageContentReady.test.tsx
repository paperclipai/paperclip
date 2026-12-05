// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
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
vi.mock("@/components/IssueRow", () => ({ IssueRow: ({ issue }: { issue: Issue }) => <span data-task>{issue.title}</span> }));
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
});
