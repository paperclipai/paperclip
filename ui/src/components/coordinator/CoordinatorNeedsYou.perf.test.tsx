// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem, IssueThreadInteraction } from "@paperclipai/shared";
import { coordinatorAttentionSummaryQueryKey } from "@/lib/coordinator-attention";
import { queryKeys } from "@/lib/queryKeys";
import { useAttentionBadge } from "@/hooks/useAttentionViews";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { isAttentionFeedLocation, isAttentionSurfaceLocation } from "@/lib/live-invalidation-policy";
import { createPageLoadRecorder, type PageLoadMeasurement } from "@/lib/browser-tracing/page-load-recorder";
import { readPageContentGates, resetPageContentGatesForTest } from "@/lib/browser-tracing/page-content-gates";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WhatNeedsMe } from "@/pages/WhatNeedsMe";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  coordinatorEnabled: true,
  attentionList: vi.fn(),
  attentionSummary: vi.fn(),
  attentionHistory: vi.fn(),
  attentionRunHistory: vi.fn(),
  listInteractions: vi.fn(),
  getDocument: vi.fn(),
  agentsList: vi.fn(),
  projectsList: vi.fn(),
  userDirectory: vi.fn(),
  boardAccess: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  setPanelVisible: vi.fn(),
}));

vi.mock("@/api/inboxDismissals", () => ({
  inboxDismissalsApi: { restore: vi.fn(async () => ({})), dismiss: vi.fn(async () => ({})) },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));
vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({
    openPanel: mocks.openPanel,
    closePanel: mocks.closePanel,
    setPanelVisible: mocks.setPanelVisible,
    panelVisible: true,
  }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));
vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));
vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn(), toggleTheme: vi.fn() }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: mocks.coordinatorEnabled, userId: "reviewer", loaded: true }),
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { list: (...args: unknown[]) => mocks.agentsList(...args) },
}));
vi.mock("@/api/projects", () => ({
  projectsApi: { list: (...args: unknown[]) => mocks.projectsList(...args) },
}));
vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: (...args: unknown[]) => mocks.userDirectory(...args),
    getCurrentBoardAccess: (...args: unknown[]) => mocks.boardAccess(...args),
  },
}));
vi.mock("@/api/attention", () => ({
  attentionApi: {
    claim: vi.fn(async () => ({})),
    close: vi.fn(async () => ({ until: null })),
    transfer: vi.fn(async () => ({})),
    list: (...args: unknown[]) => mocks.attentionList(...args),
    summary: (...args: unknown[]) => mocks.attentionSummary(...args),
    history: (...args: unknown[]) => mocks.attentionHistory(...args),
    runHistory: (...args: unknown[]) => mocks.attentionRunHistory(...args),
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: {
    listInteractions: (...args: unknown[]) => mocks.listInteractions(...args),
    getDocument: (...args: unknown[]) => mocks.getDocument(...args),
    getDocumentRevision: vi.fn(async () => ({ title: "Rollout Plan", body: "# Rollout Plan\nShip safely." })),
    acceptInteraction: vi.fn(),
    rejectInteraction: vi.fn(),
    respondToInteraction: vi.fn(),
    submitInteractionVerdicts: vi.fn(),
  },
}));
vi.mock("@/api/decisions", () => ({
  decisionsApi: { list: vi.fn(async () => []) },
}));
vi.mock("motion/react", () => ({
  LayoutGroup: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => true,
  motion: {
    div: ({ children, id, tabIndex }: { children: ReactNode; id?: string; tabIndex?: number }) => (
      <div id={id} tabIndex={tabIndex}>{children}</div>
    ),
  },
}));
vi.mock("@/components/PropertiesPanel", () => ({
  PROPERTIES_PANE_HEADER_SLOT_ID: "test-sidebar",
}));
vi.mock("@/components/IssueThreadInteractionCard", () => ({
  IssueThreadInteractionCard: ({ interaction, artifactRow }: { interaction: IssueThreadInteraction; artifactRow?: ReactNode }) => (
    <div data-testid={`hydrated-card-${interaction.id}`}>
      {artifactRow}
      <span>{interaction.title ?? interaction.id}</span>
    </div>
  ),
}));

function buildHydratedInteraction(index: number, isPlan = false): IssueThreadInteraction {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const issueId = `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  if (isPlan) {
    return {
      id,
      companyId: "22222222-2222-4222-8222-222222222222",
      issueId,
      kind: "request_confirmation",
      status: "pending",
      title: `Plan decision ${index}`,
      summary: null,
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicy: "human_only",
      legacyResolverPolicyAliases: { requested: null, effective: null },
      resolverPolicyProvenance: "explicit",
      effectiveResolverPolicySource: "requested",
      addresseeAgentId: null,
      addresseeUserId: "reviewer",
      createdByAgentId: null,
      createdByUserId: null,
      sourceRunId: null,
      sourceCommentId: null,
      resolvedByAgentId: null,
      resolvedByUserId: null,
      resolvedAt: null,
      dismissedAt: null,
      dismissedByUserId: null,
      payload: {
        version: 1,
        prompt: "Approve rollout plan?",
        target: {
          type: "issue_document",
          key: "plan",
          revisionId: "30000000-0000-4000-8000-000000000001",
        },
      },
      result: null,
      createdAt: new Date("2026-12-04T15:00:00Z"),
      updatedAt: new Date("2026-12-04T15:00:00Z"),
    };
  }
  return {
    id,
    companyId: "22222222-2222-4222-8222-222222222222",
    issueId,
    kind: "ask_user_questions",
    status: "pending",
    title: `Hydrated question ${index}`,
    summary: null,
    continuationPolicy: "wake_assignee",
    requestedResolverPolicy: "human_only",
    effectiveResolverPolicy: "human_only",
    resolverPolicy: "human_only",
    legacyResolverPolicyAliases: { requested: null, effective: null },
    resolverPolicyProvenance: "explicit",
    effectiveResolverPolicySource: "requested",
    addresseeAgentId: null,
    addresseeUserId: "reviewer",
    createdByAgentId: null,
    createdByUserId: null,
    sourceRunId: null,
    sourceCommentId: null,
    resolvedByAgentId: null,
    resolvedByUserId: null,
    resolvedAt: null,
    dismissedAt: null,
    dismissedByUserId: null,
    payload: {
      version: 1,
      questions: [
        {
          id: "q1",
          prompt: `Question prompt ${index}`,
          selectionMode: "single",
          options: [{ id: "opt-a", label: "Option A" }],
        },
      ],
    },
    result: null,
    createdAt: new Date("2026-12-04T15:00:00Z"),
    updatedAt: new Date("2026-12-04T15:00:00Z"),
  };
}

function buildAttentionCard(index: number, isPlan = false): AttentionItem {
  const interaction = buildHydratedInteraction(index, isPlan);
  return {
    id: `issue_thread_interaction:interaction:${interaction.id}`,
    companyId: "company-1",
    sourceKind: "issue_thread_interaction",
    inlineResolvable: true,
    dedupKey: `interaction:${interaction.id}`,
    dismissalKey: `attention:interaction:${interaction.id}`,
    changeFingerprint: `fp-${index}`,
    severity: "medium",
    whyNow: "Question on an issue thread.",
    decisionVerbs: [],
    closeVerbs: ["withdraw", "archive", "snooze"],
    entryRule: "pending",
    exitRule: "resolved",
    activityAt: new Date(Date.UTC(2026, 11, 4, 15, 0, 60 - index)).toISOString(),
    createdAt: new Date(Date.UTC(2026, 11, 4, 15, 0, 0)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 11, 4, 15, 0, 60 - index)).toISOString(),
    subject: {
      id: interaction.id,
      companyId: "company-1",
      kind: "interaction",
      title: interaction.title,
      identifier: null,
      status: "pending",
      href: `/DEMO/issues/DEMO-${index}#interaction-${interaction.id}`,
      metadata: {
        kind: interaction.kind,
        issueId: interaction.issueId,
        isPlanTarget: isPlan,
        targetDocumentKey: isPlan ? "plan" : null,
      },
    },
    relatedIssue: {
      id: interaction.issueId,
      companyId: "company-1",
      kind: "issue",
      identifier: `DEMO-${index}`,
      title: `Task ${index}`,
      status: "in_progress",
      href: `/DEMO/issues/DEMO-${index}`,
      metadata: {},
    },
    project: null,
    workspace: null,
    queues: [],
    originAgentName: null,
    audience: { kind: "user", userId: "reviewer", reason: "addressee" },
    interaction,
  } as unknown as AttentionItem;
}

describe("Decisions attention N+1 elimination, history gating, and page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    resetPageContentGatesForTest();
    mocks.coordinatorEnabled = true;
    mocks.agentsList.mockResolvedValue([]);
    mocks.projectsList.mockResolvedValue([]);
    mocks.userDirectory.mockResolvedValue({ users: [] });
    mocks.boardAccess.mockResolvedValue({
      userId: "reviewer",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "admin", status: "active" }],
    });
    mocks.attentionHistory.mockResolvedValue({ items: [], nextCursor: null });
    mocks.attentionRunHistory.mockResolvedValue([]);
    mocks.attentionSummary.mockResolvedValue({
      companyId: "company-1",
      generatedAt: "2026-12-04T15:00:00.000Z",
      totalCount: 5,
      deskBadgeCount: 5,
      waitingCount: 4,
      nextSnoozeAt: null,
      viewCounts: { mine: 5, unassigned: 1, company: 0, archived: 2, all: 6 },
      countsBySourceKind: {},
    });
    // Any accidental N+1 fallback stays unresolved so a regression surfaces immediately as "Loading decision…".
    mocks.listInteractions.mockImplementation(() => new Promise<never>(() => {}));
    mocks.getDocument.mockResolvedValue({ title: "Rollout Plan", body: "# Rollout Plan\nShip safely." });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    resetPageContentGatesForTest();
    vi.unstubAllGlobals();
  });

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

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

  it("renders 25 hydrated interaction cards and opens the plan review side panel with zero listInteractions N+1 calls and zero Loading decision spinners", async () => {
    const items = Array.from({ length: 25 }, (_, i) => buildAttentionCard(i + 1, i === 0));
    mocks.attentionList.mockResolvedValue({
      items,
      waitingCount: 0,
      viewCounts: { mine: 25, unassigned: 0, company: 0, archived: 0, all: 25 },
      receipts: [],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/decisions"]}>
            <CoordinatorNeedsYou />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();

    expect(container.querySelectorAll('[data-testid^="hydrated-card-"]')).toHaveLength(25);
    expect(container.textContent).not.toContain("Loading decision…");
    expect(mocks.listInteractions).not.toHaveBeenCalled();

    // Opening the plan review panel beside card 1 also reuses item.interaction with zero listInteractions calls.
    const openPlanLink = container.querySelector<HTMLAnchorElement>('a[aria-label*="Open Plan"]');
    expect(openPlanLink).not.toBeNull();
    await act(async () => {
      openPlanLink!.click();
    });
    await flush();

    expect(mocks.openPanel).toHaveBeenCalled();
    const panelContainer = document.createElement("div");
    const panelRoot = createRoot(panelContainer);
    try {
      const panelElement = mocks.openPanel.mock.calls.at(-1)?.[0] as ReactNode;
      await act(async () => {
        panelRoot.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <MemoryRouter>{panelElement}</MemoryRouter>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
      expect(panelContainer.textContent).toContain("Ship safely.");
      expect(panelContainer.textContent).not.toContain("Loading the requested document…");
      expect(panelContainer.textContent).not.toContain("Loading decision…");
      expect(mocks.listInteractions).not.toHaveBeenCalled();
    } finally {
      await act(async () => panelRoot.unmount());
    }
  });

  it("skips heavy /attention feed and duplicate recent-history queries on ?folder=history, uses cached summary counts while feed loads, and completes page.load readiness", async () => {
    expect(isAttentionFeedLocation("/DEMO/decisions", "")).toBe(true);
    expect(isAttentionFeedLocation("/DEMO/decisions", "?folder=waiting")).toBe(true);
    expect(isAttentionFeedLocation("/DEMO/decisions", "?folder=history")).toBe(false);
    expect(isAttentionSurfaceLocation("/DEMO/decisions", "")).toBe(true);
    expect(isAttentionSurfaceLocation("/DEMO/decisions", "?folder=history")).toBe(false);

    let now = 100;
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});

    // Keep auxiliary queries slow/unresolved to prove ?folder=history finishes page.load once DecisionHistoryPanel settles.
    const never = () => new Promise<never>(() => {});
    mocks.agentsList.mockImplementation(never);
    mocks.projectsList.mockImplementation(never);
    mocks.userDirectory.mockImplementation(never);
    mocks.attentionRunHistory.mockImplementation(never);

    let resolveHistory!: (value: { items: unknown[]; nextCursor: null }) => void;
    mocks.attentionHistory.mockImplementation(
      () => new Promise((resolve) => { resolveHistory = resolve; }),
    );

    const { recorder, ended, flushFrames } = startRecorder(() => now);
    recorder.begin({ routeTemplate: "/:companyPrefix/decisions", loadType: "hard", startTime: 0 });

    // Pre-seed a completed history query for a DIFFERENT scope/filter to prove
    // readiness waits on DecisionHistoryPanel's active query, not an arbitrary cached entry.
    client.setQueryData(
      ["attention", "company-1", "history", { search: "older", outcome: "", agentId: "", projectId: "", sort: "newest", scope: "all" }],
      { pages: [{ items: [], nextCursor: null }], pageParams: [undefined] },
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/decisions?folder=history"]}>
            <CoordinatorNeedsYou />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Neither the full attention feed nor the duplicate 100-item recent-history query fires on ?folder=history.
    expect(mocks.attentionList).not.toHaveBeenCalled();
    expect(mocks.attentionHistory).toHaveBeenCalledTimes(1);
    expect(mocks.attentionHistory.mock.calls[0]?.[1]).toMatchObject({ limit: 40 });
    expect(mocks.attentionSummary).toHaveBeenCalledTimes(1);
    while (rafQueue.length > 0) {
      const next = rafQueue.splice(0);
      for (const cb of next) cb(now);
    }
    flushFrames(3);
    expect(ended).toHaveLength(0);

    await act(async () => {
      resolveHistory({ items: [], nextCursor: null });
    });
    await flush();

    // Waiting tab badge shows summary's waitingCount even though feed was never fetched.
    const waitingTab = [...container.querySelectorAll<HTMLAnchorElement>('[aria-label="Inbox views"] a')].find((link) =>
      link.textContent?.startsWith("Waiting"),
    );
    expect(waitingTab?.textContent).toBe("Waiting · 4");

    now = 360;
    while (rafQueue.length > 0) {
      const next = rafQueue.splice(0);
      for (const cb of next) cb(now);
    }
    flushFrames(3);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ outcome: "ready", readySignal: "content" });

    // Now visit /decisions with cached summary counts while feed is still loading: tab badge renders immediately.
    await act(async () => root.unmount());
    root = createRoot(container);
    mocks.attentionList.mockImplementation(never);
    client.setQueryData(coordinatorAttentionSummaryQueryKey("company-1", "reviewer"), {
      companyId: "company-1",
      generatedAt: "2026-12-04T15:01:00.000Z",
      totalCount: 5,
      deskBadgeCount: 5,
      waitingCount: 4,
      nextSnoozeAt: null,
      viewCounts: { mine: 5, unassigned: 1, company: 0, archived: 2, all: 6 },
      countsBySourceKind: {},
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/decisions"]}>
            <CoordinatorNeedsYou />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    const loadingWaitingTab = [...container.querySelectorAll<HTMLAnchorElement>('[aria-label="Inbox views"] a')].find((link) =>
      link.textContent?.startsWith("Waiting"),
    );
    expect(loadingWaitingTab?.textContent).toBe("Waiting · 4");
  });

  it("passes initialInteraction through ClassicWhatNeedsMe AttentionQueueRow with zero listInteractions calls and signals page content readiness", async () => {
    mocks.coordinatorEnabled = false;
    const card = buildAttentionCard(1, false);
    mocks.attentionList.mockResolvedValue({
      companyId: "company-1",
      generatedAt: "2026-12-04T15:00:00.000Z",
      totalCount: 1,
      deskBadgeCount: 1,
      waitingCount: 0,
      viewCounts: { mine: 1, unassigned: 0, company: 0, archived: 0, all: 1 },
      countsBySourceKind: {},
      items: [card],
      receipts: [],
    });

    let now = 100;
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const never = () => new Promise<never>(() => {});
    mocks.agentsList.mockImplementation(never);
    mocks.userDirectory.mockImplementation(never);

    const { recorder, ended, flushFrames } = startRecorder(() => now);
    recorder.begin({ routeTemplate: "/:companyPrefix/decisions", loadType: "hard", startTime: 0 });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/decisions"]}>
            <WhatNeedsMe />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();

    // ClassicWhatNeedsMe auto-expands the first inline-resolvable row on initial load.
    expect(container.querySelector(`[data-testid="hydrated-card-${card.subject.id}"]`)).not.toBeNull();
    expect(container.textContent).not.toContain("Loading decision…");
    expect(mocks.listInteractions).not.toHaveBeenCalled();
    // Default view="mine" with no date bounds shares one attentionApi.list request with useAttentionBadge.
    expect(mocks.attentionList).toHaveBeenCalledTimes(1);

    now = 320;
    while (rafQueue.length > 0) {
      const next = rafQueue.splice(0);
      for (const cb of next) cb(now);
    }
    flushFrames(3);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ outcome: "ready", readySignal: "content" });
  });

  it("keeps rendered cards visible without flashing Loading decisions during a view switch", async () => {
    mocks.coordinatorEnabled = true;
    const mineCard = buildAttentionCard(1, false);
    const allCard = buildAttentionCard(2, false);
    let resolveAll!: (value: unknown) => void;
    const allPromise = new Promise((resolve) => {
      resolveAll = resolve;
    });

    mocks.boardAccess.mockResolvedValue({
      userId: "reviewer",
      source: "session",
      isInstanceAdmin: false,
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "owner" }],
    });
    mocks.attentionList.mockImplementation((_companyId: string, params: { view?: string }) => {
      if (params.view === "all") return allPromise;
      return Promise.resolve({
        companyId: "company-1",
        generatedAt: "2026-12-04T15:00:00.000Z",
        totalCount: 1,
        deskBadgeCount: 1,
        waitingCount: 0,
        viewCounts: { mine: 1, unassigned: 0, company: 0, archived: 0, all: 2 },
        countsBySourceKind: {},
        items: [mineCard],
        receipts: [],
      });
    });

    let navigateTo!: ReturnType<typeof useNavigate>;
    function NavCapture() {
      navigateTo = useNavigate();
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/decisions?view=mine"]}>
              <NavCapture />
              <CoordinatorNeedsYou />
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();

    expect(container.querySelector(`[data-testid="hydrated-card-${mineCard.subject.id}"]`)).not.toBeNull();
    expect(container.textContent).not.toContain("Loading decisions…");

    // Navigate to ?view=all while the `all` fetch is still in flight.
    await act(async () => {
      navigateTo("/decisions?view=all");
    });
    await flush();

    expect(container.querySelector(`[data-testid="hydrated-card-${mineCard.subject.id}"]`)).not.toBeNull();
    expect(container.textContent).not.toContain("Loading decisions…");

    await act(async () => {
      resolveAll({
        companyId: "company-1",
        generatedAt: "2026-12-04T15:01:00.000Z",
        totalCount: 2,
        deskBadgeCount: 1,
        waitingCount: 0,
        viewCounts: { mine: 1, unassigned: 0, company: 0, archived: 0, all: 2 },
        countsBySourceKind: {},
        items: [mineCard, allCard],
        receipts: [],
      });
      await Promise.resolve();
    });
    await flush();
    await flush();

    expect(container.querySelector(`[data-testid="hydrated-card-${allCard.subject.id}"]`)).not.toBeNull();
  });

  it("deduplicates mine feed and recent history across sequential badge + CoordinatorNeedsYou mounts while keeping invalidation immediate", async () => {
    let nowMs = Date.parse("2026-12-04T15:00:30.456Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const mineCard = buildAttentionCard(1, false);
    mocks.attentionList.mockResolvedValue({
      companyId: "company-1",
      generatedAt: "2026-12-04T15:00:00.000Z",
      totalCount: 1,
      deskBadgeCount: 1,
      waitingCount: 0,
      viewCounts: { mine: 1, unassigned: 0, company: 0, archived: 0, all: 1 },
      countsBySourceKind: {},
      items: [mineCard],
      receipts: [],
    });

    function SidebarBadgeAndDecisions({ showDecisions }: { showDecisions: boolean }) {
      const { count } = useAttentionBadge("company-1");
      return (
        <>
          <span data-sidebar-badge>{count}</span>
          {showDecisions ? <CoordinatorNeedsYou /> : null}
        </>
      );
    }

    try {
      // 1. Sidebar mounts first and loads the mine feed once.
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/decisions"]}>
                <SidebarBadgeAndDecisions showDecisions={false} />
              </MemoryRouter>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
      expect(container.querySelector("[data-sidebar-badge]")?.textContent).toBe("1");
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);

      // 2. CoordinatorNeedsYou mounts next: reuses cached mine feed (still 1x) and fetches recent history once with bucketed `since`.
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/decisions"]}>
                <SidebarBadgeAndDecisions showDecisions={true} />
              </MemoryRouter>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
      await flush();

      expect(container.querySelector(`[data-testid="hydrated-card-${mineCard.subject.id}"]`)).not.toBeNull();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionHistory).toHaveBeenCalledTimes(1);
      const historyParams = mocks.attentionHistory.mock.calls[0]?.[1] as { limit?: number; scope?: string; since?: string };
      expect(historyParams.limit).toBe(30);
      expect(historyParams.scope).toBe("mine");
      expect(historyParams.since).toBe("2026-12-03T15:00:30.456Z");

      // 3. Unmounting and remounting CoordinatorNeedsYou within staleTime reuses both feed and recent history (1x each).
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/decisions"]}>
                <SidebarBadgeAndDecisions showDecisions={false} />
              </MemoryRouter>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/decisions"]}>
                <SidebarBadgeAndDecisions showDecisions={true} />
              </MemoryRouter>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionHistory).toHaveBeenCalledTimes(1);

      // 4. Advance past both queries' staleTime (15s feed, 60s recent history) and trigger a
      //    TanStack Query focus transition: refetchOnWindowFocus: false keeps both at 1x even when stale.
      nowMs += 65_000;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionHistory).toHaveBeenCalledTimes(1);

      // 5. Explicit invalidation refreshes both feed and recent history immediately,
      //    and recent history uses a strictly newer `since` so a post-answer refetch
      //    never coalesces onto a pre-answer in-flight request.
      await act(async () => {
        await client.invalidateQueries({ queryKey: queryKeys.attention("company-1") });
      });
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(2);
      expect(mocks.attentionHistory).toHaveBeenCalledTimes(2);
      const secondHistoryParams = mocks.attentionHistory.mock.calls[1]?.[1] as { since?: string };
      expect(secondHistoryParams.since).not.toBe(historyParams.since);

      // Even if a subsequent refetch fires within the exact same millisecond, `since` still advances.
      await act(async () => {
        await client.invalidateQueries({ queryKey: queryKeys.attention("company-1") });
      });
      await flush();
      expect(mocks.attentionHistory).toHaveBeenCalledTimes(3);
      const thirdHistoryParams = mocks.attentionHistory.mock.calls[2]?.[1] as { since?: string };
      expect(Date.parse(thirdHistoryParams.since!)).toBeGreaterThan(Date.parse(secondHistoryParams.since!));
    } finally {
      focusManager.setFocused(undefined);
      dateNowSpy.mockRestore();
    }
  });

  it("avoids /attention/summary refetches when switching Decisions -> History within 60s and on window focus while keeping invalidation immediate", async () => {
    let nowMs = Date.parse("2026-12-04T15:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const mineCard = buildAttentionCard(1, false);
    mocks.attentionList.mockResolvedValue({
      companyId: "company-1",
      generatedAt: "2026-12-04T15:00:00.000Z",
      totalCount: 1,
      deskBadgeCount: 1,
      waitingCount: 2,
      nextSnoozeAt: null,
      viewCounts: { mine: 1, unassigned: 0, company: 0, archived: 0, all: 1 },
      countsBySourceKind: {},
      items: [mineCard],
      receipts: [],
    });

    let navigateTo!: ReturnType<typeof useNavigate>;
    function NavCapture() {
      navigateTo = useNavigate();
      return null;
    }

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/decisions"]}>
                <NavCapture />
                <CoordinatorNeedsYou />
              </MemoryRouter>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();
      expect(mocks.agentsList).toHaveBeenCalledTimes(1);
      expect(mocks.boardAccess).toHaveBeenCalledTimes(1);

      nowMs += 15_000;
      await act(async () => {
        navigateTo("/decisions?folder=history");
      });
      await flush();
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();
      expect(mocks.agentsList).toHaveBeenCalledTimes(1);
      expect(mocks.boardAccess).toHaveBeenCalledTimes(1);

      nowMs += 10_000;
      await act(async () => {
        navigateTo("/decisions");
      });
      await flush();
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();
      expect(mocks.agentsList).toHaveBeenCalledTimes(1);
      expect(mocks.boardAccess).toHaveBeenCalledTimes(1);

      // Advance 50s (past the old 45s OFF_SURFACE_ATTENTION_SPACING_MS, within 60s staleTime)
      // and switch to History -> reuses seeded summary with 0x /attention/summary calls.
      nowMs += 25_000;
      await act(async () => {
        navigateTo("/decisions?folder=history");
      });
      await flush();
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();
      expect(mocks.boardAccess).toHaveBeenCalledTimes(1);

      // Advance past 60s staleTime and trigger a window focus transition on History ->
      // refetchOnWindowFocus: false keeps /attention/summary at 0x.
      nowMs += 15_000;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();
      expect(mocks.agentsList).toHaveBeenCalledTimes(1);
      expect(mocks.boardAccess).toHaveBeenCalledTimes(2);

      // Explicit invalidation on History still fetches /attention/summary immediately.
      await act(async () => {
        await client.invalidateQueries({ queryKey: queryKeys.attention("company-1") });
      });
      await flush();
      expect(mocks.attentionSummary).toHaveBeenCalledTimes(1);
    } finally {
      focusManager.setFocused(undefined);
      dateNowSpy.mockRestore();
    }
  });

  it("keeps in-flight mine feed unaborted and skips /attention/summary on Active -> History toggles while preserving invalidation", async () => {
    let nowMs = Date.parse("2026-12-04T15:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const mineCard = buildAttentionCard(1, false);
    let resolveMine!: (value: unknown) => void;
    let firstSignal: AbortSignal | undefined;
    mocks.attentionList.mockImplementationOnce((_companyId: string, _params: unknown, req?: { signal?: AbortSignal }) => {
      firstSignal = req?.signal;
      return new Promise((resolve) => {
        resolveMine = resolve;
      });
    });

    let navigateTo!: ReturnType<typeof useNavigate>;
    function DecisionsWithSidebar() {
      navigateTo = useNavigate();
      const count = useCoordinatorAttentionCount("company-1", true);
      return (
        <>
          <span data-nav-badge>{count}</span>
          <CoordinatorNeedsYou />
        </>
      );
    }

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/decisions"]}>
                <DecisionsWithSidebar />
              </MemoryRouter>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(firstSignal).toBeInstanceOf(AbortSignal);
      expect(firstSignal?.aborted).toBe(false);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();

      await act(async () => {
        navigateTo("/decisions?folder=history");
      });
      await flush();
      expect(firstSignal?.aborted).toBe(false);
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();

      await act(async () => {
        resolveMine({
          companyId: "company-1",
          generatedAt: "2026-12-04T15:00:00.000Z",
          totalCount: 2,
          deskBadgeCount: 2,
          waitingCount: 3,
          nextSnoozeAt: null,
          viewCounts: { mine: 2, unassigned: 0, company: 0, archived: 0, all: 2 },
          countsBySourceKind: {},
          items: [mineCard],
          receipts: [],
        });
      });
      await flush();
      await flush();
      expect(container.querySelector("[data-nav-badge]")?.textContent).toBe("2");
      expect(mocks.attentionSummary).not.toHaveBeenCalled();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);

      await act(async () => {
        navigateTo("/decisions");
      });
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();

      nowMs += 90_000;
      await act(async () => {
        navigateTo("/decisions?folder=history");
      });
      await flush();
      await flush();
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
      expect(mocks.attentionSummary).not.toHaveBeenCalled();

      await act(async () => {
        await client.invalidateQueries({ queryKey: queryKeys.attention("company-1") });
      });
      await flush();
      expect(mocks.attentionSummary).toHaveBeenCalledTimes(1);
      expect(mocks.attentionList).toHaveBeenCalledTimes(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
