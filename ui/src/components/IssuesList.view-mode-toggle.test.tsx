// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { IssuesList } from "./IssuesList";

const api = vi.hoisted(() => ({ listCompact: vi.fn(), listLabels: vi.fn() }));
const settings = vi.hoisted(() => ({ streamlined: true, navigate: vi.fn() }));

vi.mock("@/api/issues", () => ({ issuesApi: api }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: settings.streamlined }) }));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => false }));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({ useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }) }));
vi.mock("@/lib/router", () => ({ useNavigate: () => settings.navigate, Link: ({ children }: { children: ReactNode }) => <a>{children}</a> }));
vi.mock("./IssueRow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./IssueRow")>()),
  IssueRow: ({ issue }: { issue: Issue }) => <span data-task-row>{issue.title}</span>,
}));
vi.mock("./KanbanBoard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./KanbanBoard")>()),
  KanbanBoard: ({ issues }: { issues: Issue[] }) => (
    <div data-board>{issues.map((issue) => <span key={issue.id} data-task-row>{issue.title}</span>)}</div>
  ),
}));

describe("IssuesList view mode toggle", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  let tasks: Issue[];

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    const { createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>(
      "../../storybook/fixtures/paperclipData",
    );
    tasks = [
      createIssue({ id: "task-1", companyId: "company-1", title: "Sample task", parentId: null }),
    ];
    api.listCompact.mockResolvedValue(tasks);
    api.listLabels.mockResolvedValue([]);
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    client.setQueryData(queryKeys.access.companyUserDirectory("company-1"), { users: [] });
    client.setQueryData(queryKeys.instance.experimentalSettings, {
      enableIsolatedWorkspaces: false,
      enableExternalObjects: false,
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  it("renders a segmented view-mode toggle with an animated indicator and switches cleanly between list and board", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <IssuesList
            issues={tasks}
            agents={[]}
            projects={[]}
            viewStateKey="view-mode-toggle-test"
            toolbarPresentation="collection"
            onUpdateIssue={() => {}}
          />
        </QueryClientProvider>,
      );
    });

    const toggle = container.querySelector<HTMLElement>('[role="group"][aria-label="View mode"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.classList.contains("issues-view-mode-toggle")).toBe(true);
    expect(toggle?.getAttribute("data-view-mode")).toBe("list");

    const indicator = toggle?.querySelector<HTMLElement>(".issues-view-mode-toggle-indicator");
    expect(indicator).not.toBeNull();
    expect(indicator?.getAttribute("aria-hidden")).toBe("true");

    const listButton = toggle?.querySelector<HTMLButtonElement>('button[aria-label="List view"]');
    const boardButton = toggle?.querySelector<HTMLButtonElement>('button[aria-label="Board view"]');
    expect(listButton?.classList.contains("issues-view-mode-toggle-button")).toBe(true);
    expect(boardButton?.classList.contains("issues-view-mode-toggle-button")).toBe(true);
    expect(listButton?.type).toBe("button");
    expect(boardButton?.type).toBe("button");
    expect(listButton?.getAttribute("aria-pressed")).toBe("true");
    expect(boardButton?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      boardButton?.click();
    });

    expect(toggle?.getAttribute("data-view-mode")).toBe("board");
    expect(listButton?.getAttribute("aria-pressed")).toBe("false");
    expect(boardButton?.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      listButton?.click();
    });

    expect(toggle?.getAttribute("data-view-mode")).toBe("list");
    expect(listButton?.getAttribute("aria-pressed")).toBe("true");
    expect(boardButton?.getAttribute("aria-pressed")).toBe("false");
  });
});
