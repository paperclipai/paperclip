// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { Routines } from "./Routines";
import { Approvals } from "./Approvals";
import { OrgChart } from "./OrgChart";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const mocks = vi.hoisted(() => ({
  listRoutines: vi.fn(), listFolders: vi.fn(), listAgents: vi.fn(), listOrg: vi.fn(), listProjects: vi.fn(),
  listUsers: vi.fn(), listIssues: vi.fn(), issueSummaries: vi.fn(), listLiveRuns: vi.fn(), listApprovals: vi.fn(),
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a> };
});
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
    loading: false,
  }),
}));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("../hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: false }) }));
vi.mock("../hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("../hooks/useUpdateIssueMutation", () => ({ useUpdateIssueMutation: () => ({ mutate: vi.fn() }) }));
vi.mock("@/hooks/useRecordRoutineRunInRecents", () => ({ useRecordRoutineRunInRecents: () => vi.fn() }));
vi.mock("@/hooks/useCloudInstance", () => ({ useCloudInstance: () => null }));
vi.mock("@/hooks/useHiddenSettings", () => ({ useHiddenSettings: () => ({ hidden: new Set<string>() }) }));
vi.mock("@/hooks/useResourceMemberships", () => ({
  useResourceMemberships: () => ({ data: { starredAgentIds: [] } }),
  useResourceMembershipMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("../hooks/useSharedPolling", () => ({
  useSharedPollingQuery: (opts: { enabled: boolean; refetchInterval: number | false }) => ({
    enabled: opts.enabled,
    refetchInterval: opts.refetchInterval,
  }),
  usePublishSharedQueryData: () => {},
}));
vi.mock("../api/routines", () => ({ routinesApi: { list: mocks.listRoutines, update: vi.fn(), run: vi.fn() } }));
vi.mock("../api/folders", () => ({ foldersApi: { list: mocks.listFolders, create: vi.fn(), update: vi.fn(), delete: vi.fn(), moveItem: vi.fn() } }));
vi.mock("../api/access", () => ({ accessApi: { listUserDirectory: mocks.listUsers } }));
vi.mock("../api/issues", () => ({ issuesApi: { list: mocks.listIssues, summaries: mocks.issueSummaries } }));
vi.mock("../api/heartbeats", () => ({ heartbeatsApi: { liveRunsForCompany: mocks.listLiveRuns } }));
vi.mock("../api/approvals", () => ({ approvalsApi: { list: mocks.listApprovals, approve: vi.fn(), reject: vi.fn() } }));
vi.mock("../api/agents", () => ({ agentsApi: { list: mocks.listAgents, org: mocks.listOrg } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: mocks.listAgents, org: mocks.listOrg } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: mocks.listProjects } }));
vi.mock("../components/routine-page/RoutineCreateDialog", () => ({ RoutineCreateDialog: () => null }));
vi.mock("../components/RoutineRunVariablesDialog", () => ({ RoutineRunVariablesDialog: () => null }));
vi.mock("../components/PageTabBar", () => ({ PageTabBar: () => null }));
vi.mock("../components/IssuesList", () => ({ IssuesList: () => <div data-testid="issues-list" /> }));
vi.mock("../components/ApprovalCard", () => ({ ApprovalCard: ({ approval }: { approval: { id: string } }) => <div>{approval.id}</div> }));

async function flush() {
  await act(async () => { await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); });
}
function triggerWindowFocus() {
  act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
}

describe("Routines, Approvals, and OrgChart focus & revisit cache", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  let nowMs: number;
  let dateNowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    nowMs = Date.now();
    dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    window.localStorage.clear();
    mocks.listRoutines.mockReset().mockResolvedValue([]);
    mocks.listFolders.mockReset().mockResolvedValue({ folders: [], counts: { all: 0, unfiled: 0, byFolderId: {} } });
    mocks.listAgents.mockReset().mockResolvedValue([]);
    mocks.listOrg.mockReset().mockResolvedValue([{ id: "agent-1", name: "CEO", role: "ceo", status: "active", reports: [] }]);
    mocks.listProjects.mockReset().mockResolvedValue([]);
    mocks.listUsers.mockReset().mockResolvedValue({ users: [] });
    mocks.listIssues.mockReset().mockResolvedValue([]);
    mocks.issueSummaries.mockReset().mockResolvedValue([]);
    mocks.listLiveRuns.mockReset().mockResolvedValue([]);
    mocks.listApprovals.mockReset().mockResolvedValue([]);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); client.clear(); dateNowSpy.mockRestore(); });

  it("suppresses focus and revisit refetches on Routines while preserving invalidation", async () => {
    const renderRoutines = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/PAP/routines?tab=runs&q=nightly"]}>
          <Routes><Route path="/PAP/routines" element={<Routines />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    await act(async () => { root.render(renderRoutines()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(2);
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderRoutines()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(2);
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);

    nowMs += 120_000;
    triggerWindowFocus();
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(2);
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderRoutines()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(4);
    expect(mocks.listIssues).toHaveBeenCalledTimes(2);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(2);

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.routines.list(COMPANY_ID) });
      await client.invalidateQueries({ queryKey: queryKeys.issues.list(COMPANY_ID) });
      await client.invalidateQueries({ queryKey: queryKeys.liveRuns(COMPANY_ID) });
    });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(6);
    expect(mocks.listIssues).toHaveBeenCalledTimes(3);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(3);
  });

  it("suppresses focus and revisit refetches on Approvals, forwards signal, and refetches on invalidation", async () => {
    const renderApprovals = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/PAP/approvals/pending"]}>
          <Routes><Route path="/PAP/approvals/:status" element={<Approvals />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    await act(async () => { root.render(renderApprovals()); });
    await flush();
    expect(mocks.listApprovals).toHaveBeenCalledTimes(1);
    expect(mocks.listApprovals.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderApprovals()); });
    await flush();
    expect(mocks.listApprovals).toHaveBeenCalledTimes(1);

    nowMs += 120_000;
    triggerWindowFocus();
    await flush();
    expect(mocks.listApprovals).toHaveBeenCalledTimes(1);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderApprovals()); });
    await flush();
    expect(mocks.listApprovals).toHaveBeenCalledTimes(2);

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.approvals.list(COMPANY_ID) });
    });
    await flush();
    expect(mocks.listApprovals).toHaveBeenCalledTimes(3);
  });

  it("suppresses focus, background polling, and revisit refetches on OrgChart task runs while preserving invalidation", async () => {
    const renderOrg = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/PAP/org"]}>
          <Routes><Route path="/PAP/org" element={<OrgChart enableTaskLayer />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    const enableTasks = async () => {
      const btn = Array.from(container.querySelectorAll("button")).find((el) => el.textContent?.includes("Tasks"));
      expect(btn).toBeTruthy();
      await act(async () => { btn!.click(); });
      await flush();
    };

    await act(async () => { root.render(renderOrg()); });
    await flush();
    await enableTasks();
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);

    const query = client.getQueryCache().find({ queryKey: [...queryKeys.liveRuns(COMPANY_ID), "org-chart-tasks"] });
    const observerOpts = query?.observers[0]?.options as { refetchIntervalInBackground?: boolean } | undefined;
    expect(observerOpts?.refetchIntervalInBackground).toBe(false);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderOrg()); });
    await flush();
    await enableTasks();
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);

    nowMs += 120_000;
    triggerWindowFocus();
    await flush();
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderOrg()); });
    await flush();
    await enableTasks();
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(2);

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.liveRuns(COMPANY_ID) });
    });
    await flush();
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(3);
  });
});
