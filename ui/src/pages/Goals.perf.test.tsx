// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Goal } from "@paperclipai/shared";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";
import { queryKeys } from "@/lib/queryKeys";
import { Goals } from "./Goals";
import { GoalDetail } from "./GoalDetail";
import { useCloudTrialStatus } from "@/hooks/useCloudTrialStatus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const goalFixture: Goal = {
  id: "goal-1",
  companyId: "company-1",
  title: "Eliminate query churn",
  description: "Reuse warm caches across Goals and GoalDetail.",
  level: "company",
  status: "active",
  parentId: null,
  ownerAgentId: "agent-1",
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const apiMocks = vi.hoisted(() => ({
  goalsList: vi.fn(async () => [goalFixture]),
  goalsGet: vi.fn(async () => goalFixture),
  goalsUpdate: vi.fn(async () => goalFixture),
  projectsList: vi.fn(async () => []),
  agentsList: vi.fn(async () => [{ id: "agent-1", name: "Ada", companyId: "company-1" }]),
  experimentalGet: vi.fn(async () => ({ enableCloudTrialInference: true })),
  cloudInferenceStatus: vi.fn(async () => ({
    enabled: true,
    status: "active",
    trialAgentIds: [],
    heldIssues: [],
  })),
}));

vi.mock("../api/goals", () => ({
  goalsApi: {
    list: apiMocks.goalsList,
    get: apiMocks.goalsGet,
    update: apiMocks.goalsUpdate,
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: apiMocks.projectsList,
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: apiMocks.agentsList,
  },
}));

vi.mock("../api/assets", () => ({
  assetsApi: {
    uploadImage: vi.fn(),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: apiMocks.experimentalGet,
  },
}));

vi.mock("@/api/cloud-inference", () => ({
  cloudInferenceApi: {
    getStatus: apiMocks.cloudInferenceStatus,
  },
}));

vi.mock("@/hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => null,
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({
    openNewGoal: vi.fn(),
  }),
}));

const openPanelMock = vi.fn();
vi.mock("../context/PanelContext", () => ({
  usePanel: () => ({
    openPanel: openPanelMock,
    closePanel: vi.fn(),
    panelVisible: true,
    setPanelVisible: vi.fn(),
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    setBreadcrumbs: vi.fn(),
  }),
}));

vi.mock("../components/InlineEditor", () => ({
  InlineEditor: ({ value, as: Tag = "div", className }: { value: string; as?: "h2" | "p" | "div"; className?: string }) => (
    <Tag className={className}>{value}</Tag>
  ),
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({ to, children, ...props }: { to: string; children: ReactNode } & React.ComponentProps<"a">) => (
      <a href={to} {...props}>{children}</a>
    ),
  };
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("Goals -> GoalDetail query cache reuse & useCloudTrialStatus options", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    client.clear();
    container.remove();
  });

  it("reuses warm goals.list and seeds goals.detail without refetching within 60s", async () => {
    // 1. Mount Goals list page to warm goals.list cache
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter key="list" initialEntries={["/goals"]}>
            <Routes>
              <Route path="/goals" element={<Goals />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(apiMocks.goalsList).toHaveBeenCalledTimes(1);
    expect(apiMocks.goalsGet).toHaveBeenCalledTimes(0);

    // Pre-warm agents & projects caches as the app shell would
    client.setQueryData(queryKeys.agents.list("company-1"), [{ id: "agent-1", name: "Ada", companyId: "company-1" }]);
    client.setQueryData(queryKeys.projects.list("company-1", { includeArchived: true }), []);

    // 2. Navigate to GoalDetail and also render the panel content (GoalProperties)
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter key="detail" initialEntries={["/goals/goal-1"]}>
            <Routes>
              <Route path="/goals/:goalId" element={<GoalDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Render GoalProperties passed to openPanel to verify it also reuses caches
    const panelElement = openPanelMock.mock.calls.at(-1)?.[0] as ReactNode;
    expect(panelElement).toBeTruthy();

    const panelContainer = document.createElement("div");
    document.body.appendChild(panelContainer);
    const panelRoot = createRoot(panelContainer);
    await act(async () => {
      panelRoot.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>{panelElement}</MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Goals list should NOT have refetched on GoalDetail or GoalProperties mount
    expect(apiMocks.goalsList).toHaveBeenCalledTimes(1);
    // Goal detail should have been seeded from warm goals.list with initialDataUpdatedAt -> 0 network fetches
    expect(apiMocks.goalsGet).toHaveBeenCalledTimes(0);
    // Warm agents & projects caches should NOT have refetched
    expect(apiMocks.agentsList).toHaveBeenCalledTimes(0);
    expect(apiMocks.projectsList).toHaveBeenCalledTimes(0);
    expect(container.textContent).toContain("Eliminate query churn");

    // Verify refetchOnWindowFocus is disabled on goals.list and goals.detail
    const listQuery = client.getQueryCache().find({ queryKey: queryKeys.goals.list("company-1") });
    const detailQuery = client.getQueryCache().find({ queryKey: queryKeys.goals.detail("goal-1") });
    expect((listQuery?.options as { refetchOnWindowFocus?: boolean })?.refetchOnWindowFocus).toBe(false);
    expect((detailQuery?.options as { refetchOnWindowFocus?: boolean })?.refetchOnWindowFocus).toBe(false);

    act(() => {
      panelRoot.unmount();
    });
    panelContainer.remove();
  });

  it("fetches goals.detail when cached goals.list item is missing detail fields", async () => {
    // Seed a partial summary (missing description/parentId/ownerAgentId)
    const partialGoal = {
      id: "goal-1",
      companyId: "company-1",
      title: "Partial summary",
      level: "company",
      status: "active",
      createdAt: new Date("2026-08-01T10:00:00Z"),
      updatedAt: new Date("2026-08-01T10:00:00Z"),
    } as unknown as Goal;
    client.setQueryData(queryKeys.goals.list("company-1"), [partialGoal]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter key="detail" initialEntries={["/goals/goal-1"]}>
            <Routes>
              <Route path="/goals/:goalId" element={<GoalDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(apiMocks.goalsGet).toHaveBeenCalledTimes(1);
  });

  it("refetches goals.detail when cached goals.list entry is older than 60s", async () => {
    const staleTimestamp = Date.now() - 65_000;
    client.setQueryData(queryKeys.goals.list("company-1"), [goalFixture], {
      updatedAt: staleTimestamp,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter key="detail" initialEntries={["/goals/goal-1"]}>
            <Routes>
              <Route path="/goals/:goalId" element={<GoalDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(apiMocks.goalsGet).toHaveBeenCalledTimes(1);
  });

  it("useCloudTrialStatus preserves experimentalSettingsQueryOptions staleTime and sets 2m staleTime on cloudInference.status", async () => {
    function Harness() {
      const state = useCloudTrialStatus("company-1");
      return <div data-testid="trial">{String(state.shouldQuery)}</div>;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Harness />
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();

    const expQuery = client.getQueryCache().find({ queryKey: queryKeys.instance.experimentalSettings });
    const statusQuery = client.getQueryCache().find({ queryKey: queryKeys.cloudInference.status("company-1") });

    expect((expQuery?.options as { staleTime?: number })?.staleTime).toBe(
      experimentalSettingsQueryOptions.staleTime,
    );
    expect((expQuery?.options as { refetchOnWindowFocus?: boolean })?.refetchOnWindowFocus).toBe(false);

    expect((statusQuery?.options as { staleTime?: number })?.staleTime).toBe(2 * 60_000);
    expect((statusQuery?.options as { refetchOnWindowFocus?: boolean })?.refetchOnWindowFocus).toBe(false);
  });

  it("seeds GoalDetail from a 500-goal cached list with linear, deterministically bounded scan work", async () => {
    const goalCount = 500;
    const targetId = `goal-${goalCount}`;
    const maxIdReads = goalCount * 3;
    let idReads = 0;

    const largeGoals: Goal[] = Array.from({ length: goalCount }, (_, index) => {
      const id = `goal-${index + 1}`;
      const base: Goal = {
        ...goalFixture,
        id,
        title: `Goal ${index + 1}`,
        parentId: index === 0 ? null : "goal-1",
      };
      Object.defineProperty(base, "id", {
        enumerable: true,
        get() {
          idReads += 1;
          if (idReads > maxIdReads) {
            throw new Error(`Goal list scan exceeded linear bound (${idReads} > ${maxIdReads})`);
          }
          return id;
        },
      });
      return base;
    });

    client.setQueryData(queryKeys.goals.list("company-1"), largeGoals);
    client.setQueryData(queryKeys.projects.list("company-1", { includeArchived: true }), []);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter key="large-detail" initialEntries={[`/goals/${targetId}`]}>
            <Routes>
              <Route path="/goals/:goalId" element={<GoalDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(apiMocks.goalsGet).toHaveBeenCalledTimes(0);
    expect(apiMocks.goalsList).toHaveBeenCalledTimes(0);
    expect(container.textContent).toContain(`Goal ${goalCount}`);
    expect(idReads).toBeGreaterThanOrEqual(goalCount);
    expect(idReads).toBeLessThanOrEqual(maxIdReads);
  });
});
