// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { Routines } from "./Routines";
import { Routines as ProductionRoutines } from "./Routines.production";
import { Approvals } from "./Approvals";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const mocks = vi.hoisted(() => ({
  streamlinedUiEnabled: true,
  listRoutines: vi.fn(), listFolders: vi.fn(), listAgents: vi.fn(), listProjects: vi.fn(),
  listUsers: vi.fn(), listIssues: vi.fn(), listLiveRuns: vi.fn(), listApprovals: vi.fn(),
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
vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: mocks.streamlinedUiEnabled }),
}));
vi.mock("../hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("../hooks/useUpdateIssueMutation", () => ({ useUpdateIssueMutation: () => ({ mutate: vi.fn() }) }));
vi.mock("@/hooks/useUpdateIssueMutation", () => ({ useUpdateIssueMutation: () => ({ mutate: vi.fn() }) }));
vi.mock("@/hooks/useRecordRoutineRunInRecents", () => ({ useRecordRoutineRunInRecents: () => vi.fn() }));
vi.mock("../hooks/useSharedPolling", () => ({
  useSharedPollingQuery: (opts: { enabled: boolean; refetchInterval: number | false }) => ({
    enabled: opts.enabled,
    refetchInterval: opts.refetchInterval,
  }),
  usePublishSharedQueryData: () => {},
}));
vi.mock("../api/routines", () => ({ routinesApi: { list: mocks.listRoutines, update: vi.fn(), run: vi.fn() } }));
vi.mock("@/api/routines", () => ({ routinesApi: { list: mocks.listRoutines, update: vi.fn(), run: vi.fn() } }));
vi.mock("../api/folders", () => ({ foldersApi: { list: mocks.listFolders, create: vi.fn(), update: vi.fn(), delete: vi.fn(), moveItem: vi.fn() } }));
vi.mock("@/api/folders", () => ({ foldersApi: { list: mocks.listFolders, create: vi.fn(), update: vi.fn(), delete: vi.fn(), moveItem: vi.fn() } }));
vi.mock("../api/access", () => ({ accessApi: { listUserDirectory: mocks.listUsers } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: mocks.listUsers } }));
vi.mock("../api/issues", () => ({ issuesApi: { list: mocks.listIssues } }));
vi.mock("@/api/issues", () => ({ issuesApi: { list: mocks.listIssues } }));
vi.mock("../api/heartbeats", () => ({ heartbeatsApi: { liveRunsForCompany: mocks.listLiveRuns } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { liveRunsForCompany: mocks.listLiveRuns } }));
vi.mock("../api/approvals", () => ({ approvalsApi: { list: mocks.listApprovals, approve: vi.fn(), reject: vi.fn() } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: mocks.listAgents } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: mocks.listProjects } }));
vi.mock("../components/routine-page/RoutineCreateDialog", () => ({ RoutineCreateDialog: () => null }));
vi.mock("../components/RoutineRunVariablesDialog", () => ({ RoutineRunVariablesDialog: () => null }));
vi.mock("../components/PageTabBar", () => ({ PageTabBar: () => null }));
vi.mock("../components/TaskCollection", () => ({ TaskCollection: () => <div data-testid="issues-list" /> }));
vi.mock("../components/ApprovalCard", () => ({ ApprovalCard: ({ approval }: { approval: { id: string } }) => <div>{approval.id}</div> }));

async function flush() {
  await act(async () => { await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); });
}
function triggerWindowFocus() {
  act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
}

describe("Routines (streamlined & production) and Approvals focus & revisit cache", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  let nowMs: number;
  let dateNowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    nowMs = Date.now();
    dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    window.localStorage.clear();
    mocks.streamlinedUiEnabled = true;
    mocks.listRoutines.mockReset().mockResolvedValue([]);
    mocks.listFolders.mockReset().mockResolvedValue({ folders: [], counts: { all: 0, unfiled: 0, byFolderId: {} } });
    mocks.listAgents.mockReset().mockResolvedValue([]);
    mocks.listProjects.mockReset().mockResolvedValue([]);
    mocks.listUsers.mockReset().mockResolvedValue({ users: [] });
    mocks.listIssues.mockReset().mockResolvedValue([]);
    mocks.listLiveRuns.mockReset().mockResolvedValue([]);
    mocks.listApprovals.mockReset().mockResolvedValue([]);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); client.clear(); dateNowSpy.mockRestore(); });

  it("suppresses focus and fresh revisit refetches on streamlined Routines while refetching on expiry and invalidation", async () => {
    mocks.streamlinedUiEnabled = true;
    const renderRoutines = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/PAP/routines?q=nightly"]}>
          <Routes><Route path="/PAP/routines" element={<Routines />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    await act(async () => { root.render(renderRoutines()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(2);
    expect(mocks.listFolders).toHaveBeenCalledTimes(1);
    expect(mocks.listUsers).toHaveBeenCalledTimes(1);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderRoutines()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(2);
    expect(mocks.listFolders).toHaveBeenCalledTimes(1);
    expect(mocks.listUsers).toHaveBeenCalledTimes(1);

    nowMs += 120_000;
    triggerWindowFocus();
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(2);
    expect(mocks.listFolders).toHaveBeenCalledTimes(1);
    expect(mocks.listUsers).toHaveBeenCalledTimes(1);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderRoutines()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(4);
    expect(mocks.listFolders).toHaveBeenCalledTimes(2);
    expect(mocks.listUsers).toHaveBeenCalledTimes(2);

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.routines.list(COMPANY_ID) });
      await client.invalidateQueries({ queryKey: queryKeys.folders.list(COMPANY_ID, "routine") });
      await client.invalidateQueries({ queryKey: queryKeys.access.companyUserDirectory(COMPANY_ID) });
    });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(6);
    expect(mocks.listFolders).toHaveBeenCalledTimes(3);
    expect(mocks.listUsers).toHaveBeenCalledTimes(3);
  });

  it("suppresses focus and fresh revisit refetches on legacy ProductionRoutines while refetching on expiry and invalidation", async () => {
    mocks.streamlinedUiEnabled = false;
    const renderRuns = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/PAP/routines?tab=runs"]}>
          <Routes><Route path="/PAP/routines" element={<ProductionRoutines />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    await act(async () => { root.render(renderRuns()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(1);
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);
    expect(mocks.listIssues.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);
    expect(mocks.listUsers).toHaveBeenCalledTimes(1);
    expect(mocks.listUsers.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderRuns()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(1);
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);
    expect(mocks.listUsers).toHaveBeenCalledTimes(1);

    nowMs += 120_000;
    triggerWindowFocus();
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(1);
    expect(mocks.listIssues).toHaveBeenCalledTimes(1);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(1);
    expect(mocks.listUsers).toHaveBeenCalledTimes(1);

    await act(async () => { root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>); });
    await act(async () => { root.render(renderRuns()); });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(2);
    expect(mocks.listIssues).toHaveBeenCalledTimes(2);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(2);
    expect(mocks.listUsers).toHaveBeenCalledTimes(2);

    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.routines.list(COMPANY_ID) });
      await client.invalidateQueries({ queryKey: queryKeys.issues.list(COMPANY_ID) });
      await client.invalidateQueries({ queryKey: queryKeys.liveRuns(COMPANY_ID) });
      await client.invalidateQueries({ queryKey: queryKeys.access.companyUserDirectory(COMPANY_ID) });
    });
    await flush();
    expect(mocks.listRoutines).toHaveBeenCalledTimes(3);
    expect(mocks.listIssues).toHaveBeenCalledTimes(3);
    expect(mocks.listLiveRuns).toHaveBeenCalledTimes(3);
    expect(mocks.listUsers).toHaveBeenCalledTimes(3);
  });

  it("suppresses focus and fresh revisit refetches on Approvals, forwards signal, and refetches on expiry and invalidation", async () => {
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
});
