// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionFeed, AttentionReceipt } from "@paperclipai/shared";
import { coordinatorAttentionQueryKey, needsYouToolbarStorageKey, saveNeedsYouToolbar } from "@/lib/coordinator-attention";
import { queryKeys } from "@/lib/queryKeys";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  companyId: "company-1",
  attentionList: vi.fn(),
  attentionSummary: vi.fn(),
  attentionHistory: vi.fn(),
  attentionRunHistory: vi.fn(),
  agentsList: vi.fn(),
  projectsList: vi.fn(),
  userDirectory: vi.fn(),
  boardAccess: vi.fn(),
  setBreadcrumbs: vi.fn(),
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  setPanelVisible: vi.fn(),
}));

vi.mock("@/api/inboxDismissals", () => ({
  inboxDismissalsApi: { restore: vi.fn(async () => ({})), dismiss: vi.fn(async () => ({})) },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: mocks.companyId }),
  useOptionalCompany: () => ({ selectedCompanyId: mocks.companyId }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mocks.setBreadcrumbs }),
}));
vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({ openPanel: mocks.openPanel, closePanel: mocks.closePanel, setPanelVisible: mocks.setPanelVisible, panelVisible: false }),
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
  useCoordinatorWorkspaceEnabled: () => ({ enabled: true, userId: "reviewer", loaded: true }),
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
    taskIndex: vi.fn(async () => ({ taskIds: [] })),
  },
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

function makeFeed(companyId: string, overrides: Partial<AttentionFeed> = {}): AttentionFeed {
  return {
    companyId,
    generatedAt: "2026-12-04T15:00:00.000Z",
    totalCount: 2,
    deskBadgeCount: 2,
    waitingCount: 3,
    nextSnoozeAt: null,
    viewCounts: { mine: 2, unassigned: 0, company: 0, archived: 0, all: 2 },
    countsBySourceKind: {},
    nextCursor: null,
    items: [],
    receipts: [],
    ...overrides,
  } as AttentionFeed;
}

describe("CoordinatorNeedsYou attention dedupe and cancellation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocks.companyId = "company-1";
    mocks.agentsList.mockResolvedValue([]);
    mocks.projectsList.mockResolvedValue([]);
    mocks.userDirectory.mockResolvedValue({ users: [] });
    mocks.boardAccess.mockResolvedValue({
      userId: "reviewer",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1", "company-2"],
      memberships: [
        { companyId: "company-1", membershipRole: "admin", status: "active" },
        { companyId: "company-2", membershipRole: "admin", status: "active" },
      ],
    });
    mocks.attentionHistory.mockResolvedValue({ items: [], nextCursor: null });
    mocks.attentionRunHistory.mockResolvedValue([]);
    mocks.attentionSummary.mockResolvedValue({
      companyId: "company-1",
      generatedAt: "2026-12-04T15:02:00.000Z",
      totalCount: 4,
      deskBadgeCount: 4,
      waitingCount: 1,
      nextSnoozeAt: null,
      viewCounts: { mine: 4, unassigned: 0, company: 0, archived: 0, all: 4 },
      countsBySourceKind: {},
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.useRealTimers();
  });

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("keeps in-flight mine feed unaborted and skips /attention/summary on Active -> History while keeping invalidation immediate", async () => {
    let resolveMine!: (value: AttentionFeed) => void;
    let firstSignal: AbortSignal | undefined;
    mocks.attentionList.mockImplementationOnce((_companyId: string, _params: unknown, req?: { signal?: AbortSignal }) => {
      firstSignal = req?.signal;
      return new Promise<AttentionFeed>((resolve) => {
        resolveMine = resolve;
      });
    });

    let navigateTo!: ReturnType<typeof useNavigate>;
    function DecisionsWithSidebar() {
      navigateTo = useNavigate();
      const count = useCoordinatorAttentionCount(mocks.companyId, true);
      return (
        <>
          <span data-nav-badge>{count}</span>
          <CoordinatorNeedsYou />
        </>
      );
    }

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
      resolveMine(makeFeed("company-1"));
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

    await act(async () => {
      navigateTo("/decisions?folder=history");
    });
    await flush();
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.attention("company-1") });
    });
    await flush();
    expect(mocks.attentionSummary).toHaveBeenCalledTimes(1);
    expect(mocks.attentionList).toHaveBeenCalledTimes(1);
  });

  it("aborts an in-flight mine request on unmount and on company switch", async () => {
    const signals: AbortSignal[] = [];
    mocks.attentionList.mockImplementation((_companyId: string, _params: unknown, req?: { signal?: AbortSignal }) => {
      if (req?.signal) signals.push(req.signal);
      return new Promise<AttentionFeed>(() => {});
    });

    function Shell({ companyId }: { companyId: string }) {
      mocks.companyId = companyId;
      useCoordinatorAttentionCount(companyId, true);
      return <CoordinatorNeedsYou />;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/decisions"]}>
              <Shell companyId="company-1" />
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/decisions"]}>
              <Shell companyId="company-2" />
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(signals[0]?.aborted).toBe(true);
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);

    await act(async () => {
      root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>);
    });
    await flush();
    expect(signals[1]?.aborted).toBe(true);
  });

  it("falls back to /attention/summary after staleTime from a non-mine view and preserves interval polling on History", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T15:00:00.000Z"));
    mocks.attentionList.mockResolvedValue(makeFeed("company-1", { deskBadgeCount: 2, waitingCount: 3 }));

    let navigateTo!: ReturnType<typeof useNavigate>;
    function DecisionsWithPollingSidebar() {
      navigateTo = useNavigate();
      const count = useCoordinatorAttentionCount("company-1", true, { refetchInterval: 60_000 });
      return (
        <>
          <span data-nav-badge>{count}</span>
          <CoordinatorNeedsYou />
        </>
      );
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/decisions?view=all"]}>
              <DecisionsWithPollingSidebar />
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.attentionList).toHaveBeenCalledTimes(1);
    expect(mocks.attentionList.mock.calls[0]?.[1]).toEqual({ all: true, view: "all" });
    expect(mocks.attentionSummary).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
      navigateTo("/decisions?folder=history");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.attentionSummary).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.attentionSummary).toHaveBeenCalledTimes(2);
    expect(mocks.attentionList).toHaveBeenCalledTimes(1);
  });

  it("refetches /attention/summary when invalidation arrives on History while an earlier mine feed is still in flight", async () => {
    let resolveMine!: (value: AttentionFeed) => void;
    mocks.attentionList.mockImplementationOnce(() => new Promise<AttentionFeed>((resolve) => {
      resolveMine = resolve;
    }));

    let navigateTo!: ReturnType<typeof useNavigate>;
    function DecisionsWithSidebar() {
      navigateTo = useNavigate();
      useCoordinatorAttentionCount("company-1", true);
      return <CoordinatorNeedsYou />;
    }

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

    await act(async () => {
      navigateTo("/decisions?folder=history");
    });
    await flush();
    expect(mocks.attentionSummary).not.toHaveBeenCalled();

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.attention("company-1") });
    });
    await flush();
    expect(mocks.attentionSummary).not.toHaveBeenCalled();

    await act(async () => {
      resolveMine(makeFeed("company-1", { deskBadgeCount: 2, waitingCount: 3 }));
    });
    await flush();
    await flush();
    expect(mocks.attentionSummary).toHaveBeenCalledTimes(1);
    expect(mocks.attentionList).toHaveBeenCalledTimes(1);
  });

  it("renders cached mine personal Updates on History when the saved view is all with zero extra mine fetches", async () => {
    saveNeedsYouToolbar(needsYouToolbarStorageKey("company-1", "reviewer"), {
      assignee: "all",
      agentId: "",
      project: null,
      groupBy: "none",
    });
    const receipt = {
      id: "receipt-1",
      dismissalKey: "receipt:1",
      kind: "reassigned",
      title: "Rollout approved by teammate",
      detail: "Ready for release",
      occurredAt: "2026-12-04T14:55:00.000Z",
      actorUserId: "teammate",
      href: "/DEMO/issues/DEMO-1",
      issueIdentifier: "DEMO-1",
    } as unknown as AttentionReceipt;
    client.setQueryData(
      coordinatorAttentionQueryKey("company-1", "reviewer", "mine"),
      makeFeed("company-1", { receipts: [receipt] }),
    );
    mocks.attentionList.mockResolvedValue(makeFeed("company-1", { receipts: undefined }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/decisions?folder=history"]}>
              <CoordinatorNeedsYou />
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();

    expect(container.textContent).toContain("Updates");
    expect(container.textContent).toContain("Rollout approved by teammate");
    expect(mocks.attentionList).not.toHaveBeenCalled();
  });
});
