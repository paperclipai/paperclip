// @vitest-environment jsdom

import { act, Profiler, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { buildMineRevealSources, mineRevealSourcesQueryKey } from "@/lib/inbox-mine-reveal-sources";
import { inboxMineContextKey } from "@/hooks/useInboxMineIssues";
import { Inbox } from "./Inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  inboxMine: vi.fn(),
  approvals: vi.fn(),
  joinRequests: vi.fn(),
  agents: vi.fn(),
  projects: vi.fn(),
  directory: vi.fn(),
  labels: vi.fn(),
  dismissals: vi.fn(),
  experimentalSettings: vi.fn(),
  liveRuns: vi.fn(),
  getSession: vi.fn(),
  issueRowRender: vi.fn(),
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listCompact: vi.fn(async () => []),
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
vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: api.getSession,
  },
}));
vi.mock("@/hooks/useInboxBadge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/useInboxBadge")>(),
  useInboxDismissals: () => ({
    dismissals: [],
    dismissedAtByKey: new Map(),
    dismiss: vi.fn(),
    isLoading: false,
    hasServerData: true,
    error: null,
  }),
}));
vi.mock("@/api/inboxDismissals", () => ({ inboxDismissalsApi: { list: api.dismissals } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: api.experimentalSettings } }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { list: vi.fn(async () => []), liveRunsForCompany: api.liveRuns } }));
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
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useUpdateIssueMutation", () => ({ useUpdateIssueMutation: () => ({ mutate: vi.fn() }) }));
vi.mock("@/hooks/useIssueRowDetails", () => ({ useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }) }));
vi.mock("@/hooks/useSharedPolling", () => ({ useSharedPollingQuery: () => ({ enabled: false }), usePublishSharedQueryData: () => {} }));
vi.mock("@/lib/router", () => ({
  useSearchParams: () => [new URLSearchParams("view=mine"), vi.fn()],
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/issues", search: "?view=mine", hash: "" }),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/IssueRow", () => ({
  IssueRow: ({ issue }: { issue: Issue }) => {
    api.issueRowRender(issue.id);
    return <span data-task>{issue.title}</span>;
  },
  InboxArchiveButton: () => null,
}));
vi.mock("@/components/QueryView", () => ({
  useQueryView: (query: { data?: unknown; error?: unknown; refetch: unknown }) => ({
    kind: query.error ? "error" : query.data ? "ready" : "loading",
    error: query.error,
    retry: query.refetch,
  }),
}));

describe("Inbox settled mount performance", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    api.inboxMine.mockResolvedValue({ companyId: "company-1", userId: "user-1", issues: [], failureRuns: [], contextIssues: [] });
    api.approvals.mockResolvedValue([]);
    api.joinRequests.mockResolvedValue([]);
    api.agents.mockResolvedValue([]);
    api.projects.mockResolvedValue([]);
    api.directory.mockResolvedValue([]);
    api.labels.mockResolvedValue([]);
    api.dismissals.mockImplementation(() => new Promise<never>(() => {}));
    api.experimentalSettings.mockResolvedValue({});
    api.liveRuns.mockResolvedValue([]);
    api.getSession.mockResolvedValue({ user: { id: "user-1" }, session: { userId: "user-1" } });

    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const issue = {
      id: "issue-1",
      companyId: "company-1",
      identifier: "TST-1",
      title: "Cached task",
      status: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: "user-1",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    } as Issue;

    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" }, session: { userId: "user-1" } });
    client.setQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"), [issue]);
    client.setQueryData(inboxMineContextKey("company-1", "user-1"), {
      companyId: "company-1",
      userId: "user-1",
      issues: [issue],
      failureRuns: [],
      contextIssues: [],
    });
    client.setQueryData(
      mineRevealSourcesQueryKey("company-1", "user-1"),
      buildMineRevealSources({
        userId: "user-1",
        companyId: "company-1",
        approvals: [],
        joinRequests: [],
        dismissals: [],
        failedRunIds: [],
      }),
    );
    client.setQueryData(queryKeys.approvals.list("company-1"), []);
    client.setQueryData(queryKeys.access.joinRequests("company-1"), []);
    client.setQueryData(queryKeys.access.companyUserDirectory("company-1"), { users: [] });
    client.setQueryData(queryKeys.agents.list("company-1"), []);
    client.setQueryData(queryKeys.projects.list("company-1", { includeArchived: true }), []);
    client.setQueryData(queryKeys.issues.labels("company-1"), []);
    client.setQueryData(queryKeys.inboxDismissals("company-1"), []);
    client.setQueryData(queryKeys.instance.experimentalSettings, {});
    client.setQueryData(queryKeys.liveRuns("company-1"), []);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("does not trigger a redundant post-mount double-render or duplicate auxiliary refetches when Mine cache is already settled", async () => {
    const onRender = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Profiler id="inbox" onRender={onRender}>
            <Inbox tab="mine" surfaceLabel="Tasks" />
          </Profiler>
        </QueryClientProvider>,
      );
    });

    // Should render Inbox rows once on mount without an immediate setRevealedScope double-render
    expect(api.issueRowRender).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Cached task");

    // Fresh cached auxiliary queries owned by Inbox must not immediately re-fetch on mount
    expect(api.getSession).not.toHaveBeenCalled();
    expect(api.approvals).not.toHaveBeenCalled();
    expect(api.joinRequests).not.toHaveBeenCalled();
    expect(api.agents).not.toHaveBeenCalled();
    expect(api.projects).not.toHaveBeenCalled();
    expect(api.labels).not.toHaveBeenCalled();
    expect(api.directory).not.toHaveBeenCalled();
  });
});
