// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ApiError } from "@/api/client";
import { Search } from "./Search";
import { Approvals } from "./Approvals";
import { ApprovalDetail } from "./ApprovalDetail";
import { Companies } from "./Companies";
import { BoardChat } from "./BoardChat";
import { resolveActiveBoardIssueId } from "./board-chat-readiness";
import { Responsibilities } from "./Responsibilities";
import { ResponsibilityDetail } from "./ResponsibilityDetail";
import { queryKeys } from "../lib/queryKeys";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  companies: [] as Array<Record<string, unknown>>,
  companiesLoading: false,
  companiesError: null as unknown,
  viewer: { userId: "user-1" as string | null, loaded: true, error: null as unknown, retry: vi.fn() },
  usePageContentReady: vi.fn(),
  search: vi.fn(),
  listApprovals: vi.fn(),
  getApproval: vi.fn(),
  listApprovalComments: vi.fn(),
  listApprovalIssues: vi.fn(),
  listAgents: vi.fn(),
  listProjects: vi.fn(),
  listLabels: vi.fn(),
  listGoals: vi.fn(),
  listCompactIssues: vi.fn(),
  listIssueComments: vi.fn(),
  listFeedbackVotes: vi.fn(),
  getSession: vi.fn(),
  listUserDirectory: vi.fn(),
  companyStats: vi.fn(),
  responsibilitiesOverview: vi.fn(),
  getResponsibility: vi.fn(),
  getCoordinationOverview: vi.fn(),
  getExperimental: vi.fn(),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));
vi.mock("@/hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: state.companies,
    selectedCompanyId: state.selectedCompanyId,
    selectedCompany: state.selectedCompanyId ? { id: state.selectedCompanyId, name: "Acme", issuePrefix: "ACM" } : null,
    setSelectedCompanyId: vi.fn(),
    loading: state.companiesLoading,
    error: state.companiesError,
    retryCompanies: vi.fn(),
  }),
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: state.companies,
    selectedCompanyId: state.selectedCompanyId,
    selectedCompany: state.selectedCompanyId ? { id: state.selectedCompanyId, name: "Acme", issuePrefix: "ACM" } : null,
    setSelectedCompanyId: vi.fn(),
    loading: state.companiesLoading,
    error: state.companiesError,
    retryCompanies: vi.fn(),
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openOnboarding: vi.fn() }),
  useDialogState: () => ({ onboardingOpen: false }),
}));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("../hooks/useCloudInstance", () => ({ useCloudInstance: () => null }));
vi.mock("../hooks/useCompanyLifecycleAccess", () => ({
  useCompanyLifecycleAccess: () => ({ accessFor: () => ({ canArchive: false, canDelete: false }) }),
}));
vi.mock("@/hooks/useResolvedViewerId", () => ({ useResolvedViewerId: () => state.viewer }));
vi.mock("@/hooks/useAgentlessOnboardingAutoOpen", () => ({ useAgentlessOnboardingAutoOpen: () => {} }));

vi.mock("../api/search", () => ({ searchApi: { search: state.search } }));
vi.mock("../api/approvals", () => ({
  approvalsApi: {
    list: state.listApprovals,
    get: state.getApproval,
    listComments: state.listApprovalComments,
    listIssues: state.listApprovalIssues,
    approve: vi.fn(),
    reject: vi.fn(),
    requestRevision: vi.fn(),
    resubmit: vi.fn(),
    addComment: vi.fn(),
  },
}));
vi.mock("../api/agents", () => ({ agentsApi: { list: state.listAgents, remove: vi.fn() } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: state.listAgents, remove: vi.fn() } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: state.listProjects } }));
vi.mock("../api/goals", () => ({ goalsApi: { list: state.listGoals } }));
vi.mock("../api/issues", () => ({
  issuesApi: {
    listLabels: state.listLabels,
    listCompact: state.listCompactIssues,
    listComments: state.listIssueComments,
    listFeedbackVotes: state.listFeedbackVotes,
    upsertFeedbackVote: vi.fn(),
  },
}));
vi.mock("../api/auth", () => ({ authApi: { getSession: state.getSession } }));
vi.mock("../api/access", () => ({ accessApi: { listUserDirectory: state.listUserDirectory } }));
vi.mock("../api/companies", () => ({ companiesApi: { stats: state.companyStats, update: vi.fn(), remove: vi.fn() } }));
vi.mock("@/api/responsibilities", () => ({
  responsibilitiesApi: {
    overview: state.responsibilitiesOverview,
    get: state.getResponsibility,
    update: vi.fn(),
    remove: vi.fn(),
    link: vi.fn(),
    unlink: vi.fn(),
  },
}));
vi.mock("@/api/coordination", () => ({
  coordinationApi: { getResponsibilityOverview: state.getCoordinationOverview },
}));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: state.getExperimental } }));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  };
});

vi.mock("../components/search/SearchFilterBar", () => ({ SearchFilterBar: () => null }));
vi.mock("../components/search/SearchFilterChips", () => ({ SearchFilterChips: () => null }));
vi.mock("../components/search/SearchFilterSheet", () => ({ SearchFilterSheet: () => null, SearchFilterSheetTrigger: () => null }));
vi.mock("../components/search/SearchResultRow", () => ({
  SearchResultRow: ({ result }: { result: { id: string; title?: string } }) => <div>{result.title ?? result.id}</div>,
}));
vi.mock("../components/search/ZeroResultsRecovery", () => ({ ZeroResultsRecovery: () => null }));
vi.mock("../components/ApprovalCard", () => ({
  ApprovalCard: ({ approval }: { approval: { id: string } }) => <div data-testid="approval-card">{approval.id}</div>,
}));
vi.mock("../components/ApprovalPayload", () => ({
  approvalLabel: () => "Hire Agent",
  typeIcon: {},
  defaultTypeIcon: () => null,
  ApprovalPayloadRenderer: () => null,
}));
vi.mock("../components/ActivityFeed", () => ({ ActivityFeed: () => <div data-testid="activity-feed" /> }));
vi.mock("../components/ChatComposer", () => ({
  ChatComposer: ({ submitKey }: { submitKey: "enter" | "mod-enter" }) => (
    <div data-testid="chat-composer" data-submit-key={submitKey} />
  ),
}));
vi.mock("../components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));
vi.mock("@/components/responsibilities/DashboardChatComposer", () => ({ DashboardChatComposer: () => null }));
vi.mock("@/components/responsibilities/DashboardOutlineV2", () => ({
  DashboardOutlineV2: () => <div data-testid="responsibilities-outline-v2">Overview Ready</div>,
}));
vi.mock("@/components/responsibilities/ResponsibilityOneScreenV2", () => ({
  ResponsibilityOneScreenV2: ({ responsibility }: { responsibility: { title: string } }) => (
    <div data-testid="responsibility-detail-body">{responsibility.title}</div>
  ),
}));
vi.mock("@/components/responsibilities/AreaDialogs", () => ({
  AddAreaDialog: () => null,
  ArchiveAreaDialog: () => null,
  RenameAreaDialog: () => null,
  useRestoreArea: () => ({ mutate: vi.fn(), error: null }),
  useResponsibilityAreas: () => ({ data: [] }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverMock {
  observe() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: typeof ResizeObserverMock }).ResizeObserver = ResizeObserverMock;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function never<T>() {
  return new Promise<T>(() => {});
}

describe("Search, Approvals, ApprovalDetail, Companies, BoardChat, Responsibilities, and ResponsibilityDetail readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    state.selectedCompanyId = "company-1";
    state.companies = [];
    state.companiesLoading = false;
    state.companiesError = null;
    state.viewer = { userId: "user-1", loaded: true, error: null, retry: vi.fn() };
    state.usePageContentReady.mockReset();
    state.search.mockReset().mockReturnValue(never());
    state.listApprovals.mockReset().mockReturnValue(never());
    state.getApproval.mockReset().mockReturnValue(never());
    state.listApprovalComments.mockReset().mockReturnValue(never());
    state.listApprovalIssues.mockReset().mockReturnValue(never());
    state.listAgents.mockReset().mockReturnValue(never());
    state.listProjects.mockReset().mockReturnValue(never());
    state.listLabels.mockReset().mockReturnValue(never());
    state.listGoals.mockReset().mockReturnValue(never());
    state.listCompactIssues.mockReset().mockReturnValue(never());
    state.listIssueComments.mockReset().mockReturnValue(never());
    state.listFeedbackVotes.mockReset().mockReturnValue(never());
    state.getSession.mockReset().mockReturnValue(never());
    state.listUserDirectory.mockReset().mockReturnValue(never());
    state.companyStats.mockReset().mockReturnValue(never());
    state.responsibilitiesOverview.mockReset().mockReturnValue(never());
    state.getResponsibility.mockReset().mockReturnValue(never());
    state.getCoordinationOverview.mockReset().mockReturnValue(never());
    state.getExperimental.mockReset().mockReturnValue(never());
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  const renderPage = async (node: ReactNode) => {
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
    });
  };

  it("marks Search ready on empty query and gates active search on results or error UI", async () => {
    state.selectedCompanyId = null;
    state.companiesLoading = true;
    await renderPage(<MemoryRouter initialEntries={["/search"]}><Search /></MemoryRouter>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    state.companiesLoading = false;
    state.selectedCompanyId = "company-1";
    await renderPage(<MemoryRouter initialEntries={["/search"]}><Search /></MemoryRouter>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);

    const searchReq = deferred<Record<string, unknown>>();
    state.search.mockReturnValue(searchReq.promise);
    state.usePageContentReady.mockReset();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(<MemoryRouter initialEntries={["/search?q=perf"]}><Search /></MemoryRouter>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      searchReq.resolve({
        query: "perf",
        normalizedQuery: "perf",
        scope: "all",
        sort: "relevance",
        limit: 20,
        offset: 0,
        hasMore: false,
        zeroResults: null,
        filterOptionCounts: {},
        countsByType: { issue: 1 },
        results: [{ type: "issue", id: "issue-1", score: 1, href: "/issues/ACM-1", title: "Perf result" }],
      });
      await searchReq.promise;
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Perf result");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    state.search.mockRejectedValue(new Error("search unavailable"));
    queryClient.clear();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(<MemoryRouter initialEntries={["/search?q=broken"]}><Search /></MemoryRouter>);
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Retry");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("gates Approvals on primary list without waiting for agents and renders error UI on failure", async () => {
    const approvalsReq = deferred<Array<Record<string, unknown>>>();
    state.listApprovals.mockReturnValue(approvalsReq.promise);
    await renderPage(<MemoryRouter initialEntries={["/approvals/pending"]}><Approvals /></MemoryRouter>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      approvalsReq.resolve([{ id: "appr-1", status: "pending", createdAt: "2026-01-01T00:00:00Z", requestedByAgentId: null }]);
      await approvalsReq.promise;
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="approval-card"]')?.textContent).toBe("appr-1");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    state.listApprovals.mockRejectedValue(new Error("approvals failed"));
    queryClient.clear();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(<MemoryRouter initialEntries={["/approvals/pending"]}><Approvals /></MemoryRouter>);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    state.selectedCompanyId = null;
    state.companiesLoading = true;
    await renderPage(<MemoryRouter initialEntries={["/approvals/pending"]}><Approvals /></MemoryRouter>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    state.companiesLoading = false;
    await renderPage(<MemoryRouter initialEntries={["/approvals/pending"]}><Approvals /></MemoryRouter>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
  });

  it("gates ApprovalDetail on primary detail and renders error/retry UI on failure and not-found on 404", async () => {
    const approvalReq = deferred<Record<string, unknown>>();
    state.getApproval.mockReturnValue(approvalReq.promise);
    await renderPage(
      <MemoryRouter initialEntries={["/approvals/appr-1"]}>
        <Routes><Route path="/approvals/:approvalId" element={<ApprovalDetail />} /></Routes>
      </MemoryRouter>,
    );
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      approvalReq.resolve({
        id: "appr-1",
        companyId: "company-1",
        type: "hire_agent",
        status: "pending",
        payload: {},
        requestedByAgentId: null,
        decisionNote: null,
      });
      await approvalReq.promise;
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("appr-1");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    state.getApproval.mockRejectedValue(new ApiError("server error", 500, { error: "server error" }));
    queryClient.clear();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(
      <MemoryRouter initialEntries={["/approvals/err-500"]}>
        <Routes><Route path="/approvals/:approvalId" element={<ApprovalDetail />} /></Routes>
      </MemoryRouter>,
    );
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    state.getApproval.mockRejectedValue(new ApiError("not found", 404, { error: "not found" }));
    queryClient.clear();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(
      <MemoryRouter initialEntries={["/approvals/missing"]}>
        <Routes><Route path="/approvals/:approvalId" element={<ApprovalDetail />} /></Routes>
      </MemoryRouter>,
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Approval not found.");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("gates Companies on company context loading and renders error UI on failure", async () => {
    state.companiesLoading = true;
    await renderPage(<Companies />);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    state.companiesLoading = false;
    state.companies = [{
      id: "company-1",
      name: "Acme",
      description: null,
      status: "active",
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      createdAt: "2026-01-01T00:00:00Z",
    }];
    await renderPage(<Companies />);
    expect(container.textContent).toContain("Acme");
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);

    state.companiesError = new Error("companies failed");
    await renderPage(<Companies />);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
  });

  it.each([
    { narrow: true, coarse: true, submitKey: "mod-enter" },
    { narrow: true, coarse: false, submitKey: "mod-enter" },
    { narrow: false, coarse: true, submitKey: "mod-enter" },
    { narrow: false, coarse: false, submitKey: "enter" },
  ])("uses $submitKey for Conference Room (narrow=$narrow, coarse=$coarse)", async ({ narrow, coarse, submitKey }) => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query === "(max-width: 767px)" ? narrow : query === "(pointer: coarse)" ? coarse : false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    try {
      await renderPage(<TooltipProvider><BoardChat /></TooltipProvider>);
      expect(container.querySelector('[data-testid="chat-composer"]')?.getAttribute("data-submit-key")).toBe(submitKey);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gates BoardChat on agents, issues, and comments, caches goals 60s, and renders error UI on failure", async () => {
    const agentsReq = deferred<Array<Record<string, unknown>>>();
    const issuesReq = deferred<Array<Record<string, unknown>>>();
    const commentsReq = deferred<Array<Record<string, unknown>>>();
    state.listAgents.mockReturnValue(agentsReq.promise);
    state.listCompactIssues.mockReturnValue(issuesReq.promise);
    state.listIssueComments.mockReturnValue(commentsReq.promise);

    await renderPage(<TooltipProvider><BoardChat /></TooltipProvider>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    const goalsEntry = queryClient.getQueryCache().find({ queryKey: queryKeys.goals.list("company-1") });
    expect((goalsEntry?.options as { staleTime?: number } | undefined)?.staleTime).toBe(60_000);

    await act(async () => {
      agentsReq.resolve([{ id: "ceo-1", name: "CEO", role: "ceo", status: "active" }]);
      issuesReq.resolve([{ id: "board-1", title: "Conference Room Operations", status: "in_progress" }]);
      await Promise.all([agentsReq.promise, issuesReq.promise]);
    });
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      commentsReq.resolve([{ id: "c-1", body: "Hello", authorUserId: "user-1", authorAgentId: null, createdAt: "2026-01-01T00:00:00Z" }]);
      await commentsReq.promise;
    });
    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    vi.useFakeTimers();
    try {
      state.listAgents.mockResolvedValue([{ id: "ceo-1", name: "CEO", role: "ceo", status: "active" }]);
      state.listCompactIssues.mockResolvedValue([]);
      queryClient.clear();
      await act(async () => root.unmount());
      root = createRoot(container);
      await renderPage(<TooltipProvider><BoardChat /></TooltipProvider>);
      await act(async () => { await Promise.resolve(); });
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(container.textContent).toContain("Welcome to");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    state.listAgents.mockResolvedValue([]);
    state.listCompactIssues.mockRejectedValue(new Error("issues failed"));
    queryClient.clear();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(<TooltipProvider><BoardChat /></TooltipProvider>);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    state.selectedCompanyId = null;
    state.companiesLoading = true;
    await renderPage(<TooltipProvider><BoardChat /></TooltipProvider>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    state.companiesLoading = false;
    await renderPage(<TooltipProvider><BoardChat /></TooltipProvider>);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);

    const streamed = { companyId: "company-1", issueId: "board-streamed", createdAtFetchStartSeq: 2 };
    expect(resolveActiveBoardIssueId("company-1", null, streamed, 1)).toBe("board-streamed");
    expect(resolveActiveBoardIssueId("company-1", null, streamed, 2)).toBe("board-streamed");
    expect(resolveActiveBoardIssueId("company-1", null, streamed, 3)).toBeNull();
    expect(resolveActiveBoardIssueId("company-2", null, streamed, 2)).toBeNull();
    expect(resolveActiveBoardIssueId("company-1", "board-live", streamed, 2)).toBe("board-live");
  });

  it("gates Responsibilities without parent/child collisions and renders error UI on viewer or overview failure", async () => {
    const overviewReq = deferred<Record<string, unknown>>();
    state.responsibilitiesOverview.mockReturnValue(overviewReq.promise);
    await renderPage(<MemoryRouter initialEntries={["/responsibilities"]}><Responsibilities /></MemoryRouter>);

    const activeWhileLoading = state.usePageContentReady.mock.calls.filter((call) => call[2]?.enabled !== false);
    expect(activeWhileLoading.at(-1)?.[0]).toBe(false);
    expect(state.usePageContentReady.mock.calls.some((call) => call[2]?.enabled === false)).toBe(true);

    await act(async () => {
      overviewReq.resolve({ areas: [], responsibilities: [], proposed: [] });
      await overviewReq.promise;
    });
    await vi.waitFor(() => {
      const activeAfterLoad = state.usePageContentReady.mock.calls.filter((call) => call[2]?.enabled !== false);
      expect(activeAfterLoad.at(-1)?.[0]).toBe(true);
    });

    state.viewer = { userId: null, loaded: true, error: new Error("auth failed"), retry: vi.fn() };
    await renderPage(<MemoryRouter initialEntries={["/responsibilities"]}><Responsibilities /></MemoryRouter>);
    expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: true });
  });

  it("gates ResponsibilityDetail across experimental settings, legacy detail/error, and coordination delegation", async () => {
    const experimentalReq = deferred<{ enableRecords: boolean }>();
    const detailReq = deferred<Record<string, unknown>>();
    state.getExperimental.mockReturnValue(experimentalReq.promise);
    state.getResponsibility.mockReturnValue(detailReq.promise);
    await renderPage(
      <MemoryRouter initialEntries={["/responsibilities/resp-1"]}>
        <Routes><Route path="/responsibilities/:responsibilityId" element={<ResponsibilityDetail />} /></Routes>
      </MemoryRouter>,
    );
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      experimentalReq.resolve({ enableRecords: false });
      await experimentalReq.promise;
    });
    await vi.waitFor(() => expect(state.getResponsibility).toHaveBeenCalledWith("resp-1"));
    expect(state.usePageContentReady.mock.calls.filter((c) => c[2]?.enabled !== false).at(-1)?.[0]).toBe(false);

    await act(async () => {
      detailReq.resolve({ id: "resp-1", companyId: "company-1", ownerUserId: "user-1", title: "Release quality", status: "active" });
      await detailReq.promise;
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="responsibility-detail-body"]')?.textContent).toBe("Release quality");
      expect(state.usePageContentReady.mock.calls.filter((c) => c[2]?.enabled !== false).at(-1)?.[0]).toBe(true);
    });

    state.getExperimental.mockResolvedValue({ enableRecords: false });
    state.getResponsibility.mockRejectedValue(new ApiError("boom", 500, { error: "boom" }));
    queryClient.clear();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(
      <MemoryRouter initialEntries={["/responsibilities/resp-err"]}>
        <Routes><Route path="/responsibilities/:responsibilityId" element={<ResponsibilityDetail />} /></Routes>
      </MemoryRouter>,
    );
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.filter((c) => c[2]?.enabled !== false).at(-1)?.[0]).toBe(true);
    });

    const coordinationReq = deferred<Record<string, unknown>>();
    state.getExperimental.mockResolvedValue({ enableRecords: true });
    state.getCoordinationOverview.mockReturnValue(coordinationReq.promise);
    queryClient.clear();
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(
      <MemoryRouter initialEntries={["/responsibilities/resp-1"]}>
        <Routes><Route path="/responsibilities/:responsibilityId" element={<ResponsibilityDetail />} /></Routes>
      </MemoryRouter>,
    );
    await vi.waitFor(() => expect(state.getCoordinationOverview).toHaveBeenCalledWith("resp-1"));
    expect(state.usePageContentReady.mock.calls.some((c) => c[2]?.enabled === false)).toBe(true);
    expect(state.usePageContentReady.mock.calls.filter((c) => c[2]?.enabled !== false).at(-1)?.[0]).toBe(false);

    await act(async () => {
      coordinationReq.resolve({
        responsibility: {
          id: "resp-1",
          companyId: "company-1",
          title: "Release Ops",
          status: "active",
          description: "",
          accessMode: "private",
          primaryAgentId: null,
          supportingAgentIds: [],
          standardsMarkdown: "",
          effectivePermissions: { view: true, edit: true, manage: true },
        },
        health: { state: "on_track", summary: "On track" },
        metrics: [],
        databases: [],
        routines: [],
        requirements: [],
        skills: [],
        pendingReviews: [],
        tasks: [],
      });
      await coordinationReq.promise;
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Release Ops");
      expect(state.usePageContentReady.mock.calls.filter((c) => c[2]?.enabled !== false).at(-1)?.[0]).toBe(true);
    });
  });
});
