// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Goal } from "@paperclipai/shared";
import { Goals } from "./Goals";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  listGoals: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("../api/goals", () => ({
  goalsApi: {
    list: state.listGoals,
  },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: state.selectedCompanyId }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewGoal: vi.fn() }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));

vi.mock("../components/GoalTree", () => ({
  GoalTree: ({ goals }: { goals: Goal[] }) => (
    <div data-testid="goal-tree">{goals.map((g) => g.title).join(",")}</div>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const goalFixture: Goal = {
  id: "goal-1",
  companyId: "company-1",
  title: "Ship faster page loads",
  description: null,
  level: "company",
  status: "active",
  parentId: null,
  ownerAgentId: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

describe("Goals page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    state.selectedCompanyId = "company-1";
    state.listGoals.mockReset();
    state.usePageContentReady.mockReset();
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

  it("signals ready as soon as goals settle with data", async () => {
    const goalsRequest = deferred<Goal[]>();
    state.listGoals.mockReturnValue(goalsRequest.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <Goals />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady).toHaveBeenCalled();
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: true });

    await act(async () => {
      goalsRequest.resolve([goalFixture]);
      await goalsRequest.promise;
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Ship faster page loads");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("signals ready when the goals query settles in an error state", async () => {
    state.listGoals.mockRejectedValue(new Error("goals unavailable"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <Goals />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("disables the readiness gate and signals ready when no company is selected", async () => {
    state.selectedCompanyId = null;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <Goals />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: false });
  });
});
