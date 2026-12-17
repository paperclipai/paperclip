// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Issues } from "./Issues";

const issuesListCompactMock = vi.hoisted(() => vi.fn());
const agentsListMock = vi.hoisted(() => vi.fn());
const liveRunsMock = vi.hoisted(() => vi.fn());

vi.mock("../api/issues", () => ({
  issuesApi: {
    listCompact: issuesListCompactMock,
  },
}));
vi.mock("../api/agents", () => ({
  agentsApi: {
    list: agentsListMock,
  },
}));
vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: liveRunsMock,
  },
}));
vi.mock("@/lib/company-projects-query", () => ({
  companyProjectsQuery: (companyId: string) => ({
    queryKey: ["projects", companyId],
    queryFn: async () => [],
  }),
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));
vi.mock("../context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));
vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));
vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true }),
}));
vi.mock("../hooks/useCombinedInboxTasksEnabled", () => ({
  useCombinedInboxTasksEnabled: () => ({ enabled: false }),
}));
vi.mock("../hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, userId: "user-1", loaded: true }),
}));
vi.mock("../hooks/useShowAgentCreatedTasks", () => ({
  useShowAgentCreatedTasks: () => true,
}));
vi.mock("../hooks/useTaskArchiveAction", () => ({
  useTaskArchiveAction: () => () => null,
}));
vi.mock("../hooks/useUpdateIssueMutation", () => ({
  useUpdateIssueMutation: () => ({ mutate: vi.fn() }),
}));
vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: () => {},
}));
vi.mock("../hooks/useInboxBadge", () => ({
  useInboxBadge: () => ({ inbox: 0 }),
}));
vi.mock("@/hooks/useSharedPolling", () => ({
  useSharedPollingQuery: () => ({ enabled: false, refetchInterval: false }),
  usePublishSharedQueryData: () => {},
}));
vi.mock("../components/IssuesList", () => ({
  IssuesList: ({ issues }: { issues: Array<{ id: string }> }) => (
    <div data-testid="issues-list">{issues.length}</div>
  ),
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/issues", search: "", hash: "" }),
  useNavigate: () => vi.fn(),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Issues page index query cache reuse", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    issuesListCompactMock.mockReset();
    issuesListCompactMock.mockResolvedValue([
      { id: "issue-1", companyId: "company-1", title: "Task 1", status: "in_progress", updatedAt: "2026-10-26T10:00:00Z" },
    ]);
    agentsListMock.mockResolvedValue([]);
    liveRunsMock.mockResolvedValue([]);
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

  it("reuses fresh view=index cache across remounts and window focus without duplicate fetches", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(issuesListCompactMock).toHaveBeenCalledTimes(1));

    // Simulate switching away and back (e.g. List -> Board / view toggle remount) within staleTime.
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Issues />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(issuesListCompactMock).toHaveBeenCalledTimes(1);
  });
});
