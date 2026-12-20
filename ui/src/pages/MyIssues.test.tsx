// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MyIssues } from "./MyIssues";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  listIssues: vi.fn(),
  listCompactIssues: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("@/lib/router", async () => {
  const router = await import("react-router-dom");
  return {
    Link: router.Link,
    useNavigate: router.useNavigate,
  };
});

vi.mock("../api/issues", () => ({
  issuesApi: {
    list: state.listIssues,
    listCompact: state.listCompactIssues,
  },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: state.selectedCompanyId,
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: false }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("MyIssues cache and readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    state.selectedCompanyId = "company-1";
    state.listIssues.mockReset();
    state.listCompactIssues.mockReset();
    state.usePageContentReady.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("wires usePageContentReady, forwards AbortSignal on full list, and reuses warm cache across remounts", async () => {
    const request = deferred<Array<Record<string, unknown>>>();
    state.listIssues.mockReturnValue(request.promise);

    const renderPage = () => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <MyIssues />
        </MemoryRouter>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderPage());
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: true });

    await act(async () => {
      request.resolve([
        {
          id: "issue-1",
          identifier: "OPS-1",
          title: "Unassigned monitoring task",
          status: "in_progress",
          displayStatus: "monitoring",
          assigneeAgentId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ]);
      await request.promise;
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Unassigned monitoring task");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    expect(state.listCompactIssues).not.toHaveBeenCalled();
    expect(state.listIssues).toHaveBeenCalledTimes(1);
    expect(state.listIssues).toHaveBeenCalledWith(
      "company-1",
      undefined,
      { signal: expect.any(AbortSignal) },
    );

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);

    await act(async () => {
      root.render(renderPage());
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Unassigned monitoring task");
    });

    expect(state.listIssues).toHaveBeenCalledTimes(1);
  });
});
