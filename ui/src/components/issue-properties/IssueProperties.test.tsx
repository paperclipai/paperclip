// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { authApi } from "@/api/auth";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { issuesApi } from "@/api/issues";
import { projectsApi } from "@/api/projects";
import { queryKeys } from "@/lib/queryKeys";
import { IssueProperties } from "./IssueProperties";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockPanelVisible = true;

vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({ panelVisible: mockPanelVisible }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ABC" },
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useWorkspaceIsolationControls", () => ({
  useWorkspaceIsolationControls: () => ({ visible: false }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ isCloud: false }),
}));

vi.mock("@/hooks/useCloudHarnessPolicy", () => ({
  useCloudHarnessPolicy: () => ({ policy: null }),
}));

vi.mock("@/hooks/useProjectOrder", () => ({
  useProjectOrder: ({ projects }: { projects: unknown[] }) => ({ orderedProjects: projects }),
}));

vi.mock("@/hooks/useIssueWorkProducts", () => ({
  useIssueWorkProducts: () => ({ data: [], isError: false, refetch: vi.fn() }),
}));

vi.mock("@/hooks/useRetryNowMutation", () => ({
  useRetryNowMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("./IssuePropertiesPlansTab", () => ({
  IssuePropertiesPlansTab: () => <div data-testid="plans-tab-stub">Plans tab</div>,
}));

vi.mock("./IssuePropertiesArtifactsTab", () => ({
  IssuePropertiesArtifactsTab: () => <div data-testid="artifacts-tab-stub">Artifacts tab</div>,
}));

vi.mock("./context-usage-row", () => ({
  IssueContextUsageRow: () => null,
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: vi.fn(),
  },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(),
    runtimeState: vi.fn(),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: vi.fn(),
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    listAcceptedPlanDecompositions: vi.fn(),
    listAttachments: vi.fn(),
    listDocuments: vi.fn(),
    listLabels: vi.fn(),
    list: vi.fn(),
    getDocument: vi.fn(),
  },
}));

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-uuid-1",
    identifier: "ABC-123",
    companyId: "company-1",
    title: "Test task",
    description: null,
    status: "in_progress",
    workMode: "standard",
    priority: "medium",
    projectId: null,
    parentId: null,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    executionRunId: null,
    issueNumber: 123,
    requestDepth: 0,
    documentSummaries: [],
    legacyPlanDocument: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Issue;
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  mockPanelVisible = true;
  vi.clearAllMocks();
  vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({
    enableClassicTaskInterface: false,
    enableManagedSandboxOnly: true,
  } as Awaited<ReturnType<typeof instanceSettingsApi.getExperimental>>);
  vi.mocked(authApi.getSession).mockResolvedValue(null);
  vi.mocked(agentsApi.list).mockResolvedValue([]);
  vi.mocked(agentsApi.runtimeState).mockResolvedValue({
    agentId: "agent-1",
    companyId: "company-1",
    adapterType: "claude_local",
    sessionId: null,
    stateJson: {},
    lastRunId: null,
    lastRunStatus: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedInputTokens: 0,
    totalCostCents: 0,
    lastError: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  } as Awaited<ReturnType<typeof agentsApi.runtimeState>>);
  vi.mocked(accessApi.listUserDirectory).mockResolvedValue({ users: [] } as Awaited<ReturnType<typeof accessApi.listUserDirectory>>);
  vi.mocked(projectsApi.list).mockResolvedValue([]);
  vi.mocked(issuesApi.listAcceptedPlanDecompositions).mockResolvedValue([]);
  vi.mocked(issuesApi.listAttachments).mockResolvedValue([]);
  vi.mocked(issuesApi.listDocuments).mockResolvedValue([]);
  vi.mocked(issuesApi.listLabels).mockResolvedValue([]);
  vi.mocked(issuesApi.list).mockResolvedValue([]);
  vi.mocked(issuesApi.getDocument).mockResolvedValue(null as unknown as Awaited<ReturnType<typeof issuesApi.getDocument>>);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    queryClient.clear();
  });
  container.remove();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

describe("IssueProperties lazy query gating", () => {
  it("skips accepted-plan-decompositions on a planless task", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={makeIssue()} onUpdate={vi.fn()} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(issuesApi.listAcceptedPlanDecompositions).not.toHaveBeenCalled();
  });

  it("skips pane-tab queries when sidePanelContentOnly is true", async () => {
    const issueWithPlan = makeIssue({
      documentSummaries: [{ key: "plan", title: "Plan", format: "markdown", latestRevisionNumber: 1, updatedAt: new Date("2026-01-01T00:00:00Z") } as never],
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={issueWithPlan} onUpdate={vi.fn()} sidePanelContentOnly />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(issuesApi.listAcceptedPlanDecompositions).not.toHaveBeenCalled();
    expect(issuesApi.listAttachments).not.toHaveBeenCalled();
  });

  it("fetches accepted-plan-decompositions when owning pane tabs on a task with a plan, and defers runtime-state while the Plan tab is active", async () => {
    const issueWithPlan = makeIssue({
      documentSummaries: [{ key: "plan", title: "Plan", format: "markdown", latestRevisionNumber: 1, updatedAt: new Date("2026-01-01T00:00:00Z") } as never],
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={issueWithPlan} onUpdate={vi.fn()} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(issuesApi.listAcceptedPlanDecompositions).toHaveBeenCalledTimes(1);
    expect(agentsApi.runtimeState).not.toHaveBeenCalled();
  });

  it("defers assignee runtime-state while panelVisible is false and fetches once visible", async () => {
    mockPanelVisible = false;
    const renderProps = () => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <IssueProperties issue={makeIssue()} onUpdate={vi.fn()} sidePanelContentOnly />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderProps());
    });
    await flush();

    expect(agentsApi.runtimeState).not.toHaveBeenCalled();

    mockPanelVisible = true;
    await act(async () => {
      root.render(renderProps());
    });
    await flush();

    expect(agentsApi.runtimeState).toHaveBeenCalledTimes(1);
    expect(agentsApi.runtimeState).toHaveBeenCalledWith("agent-1", "company-1");
  });

  it("fetches assignee runtime-state when rendered inline even if panelVisible is false", async () => {
    mockPanelVisible = false;
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={makeIssue()} onUpdate={vi.fn()} inline sidePanelContentOnly />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(agentsApi.runtimeState).toHaveBeenCalledTimes(1);
    expect(agentsApi.runtimeState).toHaveBeenCalledWith("agent-1", "company-1");
  });

  it("keeps the Plan tab reachable when cached accepted plan decompositions exist without a plan document", async () => {
    queryClient.setQueryData(queryKeys.issues.acceptedPlanDecompositions("issue-uuid-1"), [
      { id: "decomp-1", sourceIssueId: "issue-uuid-1", children: [] },
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={makeIssue()} onUpdate={vi.fn()} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.querySelector('[data-testid="plans-tab-stub"]')).not.toBeNull();
  });

  it("does not refetch warm company-level queries when Show properties mounts", async () => {
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-1" }, session: { userId: "user-1" } });
    queryClient.setQueryData(queryKeys.agents.list("company-1"), []);
    queryClient.setQueryData(queryKeys.access.companyUserDirectory("company-1"), { users: [] });
    queryClient.setQueryData(queryKeys.issues.labels("company-1"), []);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={makeIssue()} onUpdate={vi.fn()} sidePanelContentOnly />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(authApi.getSession).not.toHaveBeenCalled();
    expect(agentsApi.list).not.toHaveBeenCalled();
    expect(accessApi.listUserDirectory).not.toHaveBeenCalled();
    expect(issuesApi.listLabels).not.toHaveBeenCalled();
  });

  it("forwards AbortSignal when opening the Parent picker", async () => {
    vi.mocked(issuesApi.list).mockResolvedValue([
      makeIssue({ id: "issue-uuid-2", identifier: "ABC-2", title: "Parent candidate", displayStatus: "in_review" }),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={makeIssue()} onUpdate={vi.fn()} sidePanelContentOnly />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    const parentTrigger = Array.from(container.querySelectorAll("span, div"))
      .find((el) => el.textContent?.trim() === "Parent")
      ?.nextElementSibling?.querySelector<HTMLButtonElement>("button");
    expect(parentTrigger).toBeTruthy();

    await act(async () => {
      parentTrigger!.click();
    });
    await flush();

    expect(issuesApi.list).toHaveBeenCalledTimes(1);
    expect(issuesApi.list).toHaveBeenCalledWith(
      "company-1",
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("reuses warm cache across close and reopen for Parent, searched Parent, and Blocked-by pickers", async () => {
    vi.mocked(issuesApi.list).mockResolvedValue([
      makeIssue({ id: "issue-uuid-2", identifier: "ABC-2", title: "Alpha candidate", displayStatus: "in_review" }),
      makeIssue({ id: "issue-uuid-3", identifier: "ABC-3", title: "Blocker candidate", displayStatus: "blocked" }),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={makeIssue()} onUpdate={vi.fn()} sidePanelContentOnly />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    const findRowTrigger = (label: string) =>
      Array.from(container.querySelectorAll("span, div"))
        .find((el) => el.textContent?.trim() === label)
        ?.nextElementSibling?.querySelector<HTMLButtonElement>("button");

    const setSearchInput = async (value: string) => {
      const input = document.body.querySelector<HTMLInputElement>('input[placeholder="Search tasks..."]');
      expect(input).toBeTruthy();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(input, value);
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await flush();
    };

    const parentTrigger = findRowTrigger("Parent")!;
    expect(parentTrigger).toBeTruthy();

    await act(async () => {
      parentTrigger.click();
    });
    await flush();
    expect(vi.mocked(issuesApi.list).mock.calls.filter((call) => call[1] === undefined)).toHaveLength(1);

    await setSearchInput("alpha");
    expect(vi.mocked(issuesApi.list).mock.calls.filter((call) => call[1]?.q === "alpha")).toHaveLength(1);

    await act(async () => {
      parentTrigger.click();
    });
    await flush();
    await act(async () => {
      parentTrigger.click();
    });
    await flush();
    expect(vi.mocked(issuesApi.list).mock.calls.filter((call) => call[1] === undefined)).toHaveLength(1);

    await setSearchInput("alpha");
    expect(vi.mocked(issuesApi.list).mock.calls.filter((call) => call[1]?.q === "alpha")).toHaveLength(1);

    await act(async () => {
      parentTrigger.click();
    });
    await flush();

    const blockedByTrigger = findRowTrigger("Blocked by")!;
    expect(blockedByTrigger).toBeTruthy();

    await act(async () => {
      blockedByTrigger.click();
    });
    await flush();
    expect(vi.mocked(issuesApi.list).mock.calls.filter((call) => call[1] === undefined)).toHaveLength(1);

    await setSearchInput("blocker");
    expect(vi.mocked(issuesApi.list).mock.calls.filter((call) => call[1]?.q === "blocker")).toHaveLength(1);

    await act(async () => {
      blockedByTrigger.click();
    });
    await flush();
    await act(async () => {
      blockedByTrigger.click();
    });
    await flush();
    await setSearchInput("blocker");
    expect(vi.mocked(issuesApi.list).mock.calls.filter((call) => call[1]?.q === "blocker")).toHaveLength(1);
  });
});

describe("IssueProperties external object rows", () => {
  it("lets a long row label shrink to the label column and truncate", async () => {
    const externalObject = {
      group: { object: { id: "object-1" } },
      sourceLabels: [],
      pill: {
        providerKey: "github",
        objectType: "pull_request",
        displayKey: "GitHub Pull Request",
        iconKey: "github",
        statusCategory: "unknown",
        liveness: "fresh",
      },
    } as unknown as NonNullable<ComponentProps<typeof IssueProperties>["externalObjects"]>[number];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <IssueProperties issue={makeIssue()} onUpdate={vi.fn()} externalObjects={[externalObject]} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    const label = container.querySelector('[title="GitHub Pull Request"]');
    expect(label?.classList).toContain("flex");
    expect(label?.classList).toContain("max-w-full");
    expect(label?.querySelector("span")?.classList).toContain("min-w-0");
  });
});
