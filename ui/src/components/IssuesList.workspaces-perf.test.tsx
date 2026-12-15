// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionWorkspaceSummary, Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { IssuesList } from "./IssuesList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const issuesApiMock = vi.hoisted(() => ({
  listCompact: vi.fn(async () => []),
  listLabels: vi.fn(async () => []),
}));
const executionWorkspacesApiMock = vi.hoisted(() => ({
  listSummaries: vi.fn(async () => [] as ExecutionWorkspaceSummary[]),
  listSummariesByIds: vi.fn(async () => [] as ExecutionWorkspaceSummary[]),
}));

vi.mock("@/api/issues", () => ({ issuesApi: issuesApiMock }));
vi.mock("@/api/execution-workspaces", () => ({ executionWorkspacesApi: executionWorkspacesApiMock }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: true }) }));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => false }));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({ useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }) }));
vi.mock("@/lib/router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("./IssueRow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./IssueRow")>()),
  IssueRow: ({ issue, desktopTrailing }: { issue: Issue; desktopTrailing?: ReactNode }) => (
    <div data-task-row>
      <span>{issue.title}</span>
      {desktopTrailing}
    </div>
  ),
}));

describe("IssuesList scoped executionWorkspaces summary fetching", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  let createIssue: typeof import("../../storybook/fixtures/paperclipData").createIssue;

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    ({ createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
      "../../storybook/fixtures/paperclipData",
    ));
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    client.setQueryData(queryKeys.access.companyUserDirectory("company-1"), { users: [] });
    client.setQueryData(queryKeys.instance.experimentalSettings, {
      enableIsolatedWorkspaces: true,
      enableExternalObjects: false,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  it("makes zero execution-workspaces requests when loaded issues reference no executionWorkspaceId", async () => {
    const tasks = [
      createIssue({ id: "task-1", companyId: "company-1", title: "Plain task one", executionWorkspaceId: null }),
      createIssue({ id: "task-2", companyId: "company-1", title: "Plain task two", executionWorkspaceId: null }),
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <IssuesList
            issues={tasks}
            agents={[]}
            projects={[]}
            viewStateKey="scoped-workspaces-empty"
            onUpdateIssue={() => {}}
          />
        </QueryClientProvider>,
      );
    });

    expect(container.querySelectorAll("[data-task-row]")).toHaveLength(2);
    expect(executionWorkspacesApiMock.listSummaries).not.toHaveBeenCalled();
    expect(executionWorkspacesApiMock.listSummariesByIds).not.toHaveBeenCalled();
  });

  it("fetches only referenced execution workspace IDs via listSummariesByIds and labels grouped workspaces", async () => {
    localStorage.setItem(
      "scoped-workspaces-grouped:company-1",
      JSON.stringify({ viewMode: "list", groupBy: "workspace", nestingEnabled: false }),
    );
    executionWorkspacesApiMock.listSummariesByIds.mockResolvedValue([
      {
        id: "exec-alpha",
        name: "Alpha Worktree",
        mode: "isolated_workspace",
        projectWorkspaceId: "pw-1",
      } as ExecutionWorkspaceSummary,
      {
        id: "exec-beta",
        name: "Beta Worktree",
        mode: "isolated_workspace",
        projectWorkspaceId: "pw-1",
      } as ExecutionWorkspaceSummary,
    ]);

    const tasks = [
      createIssue({ id: "task-a", companyId: "company-1", title: "Alpha task", executionWorkspaceId: "exec-beta" }),
      createIssue({ id: "task-b", companyId: "company-1", title: "Beta task", executionWorkspaceId: "exec-alpha" }),
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <IssuesList
            issues={tasks}
            agents={[]}
            projects={[]}
            viewStateKey="scoped-workspaces-grouped"
            onUpdateIssue={() => {}}
          />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Alpha Worktree");
      expect(container.textContent).toContain("Beta Worktree");
    });
    expect(executionWorkspacesApiMock.listSummaries).not.toHaveBeenCalled();
    expect(executionWorkspacesApiMock.listSummariesByIds).toHaveBeenCalledTimes(1);
    expect(executionWorkspacesApiMock.listSummariesByIds).toHaveBeenCalledWith("company-1", [
      "exec-alpha",
      "exec-beta",
    ]);
  });
});
