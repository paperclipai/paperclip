// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { MyIssues, MY_ISSUES_QUERY_FILTERS } from "./MyIssues";

const api = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("@/api/issues", () => ({ issuesApi: api }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: false }),
}));
vi.mock("@/components/StatusIcon", () => ({ StatusIcon: () => null }));
vi.mock("@/components/EntityRow", () => ({
  EntityRow: ({ title }: { title: string }) => <span data-task-row>{title}</span>,
}));

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;

const task = (id: string, title: string): Issue =>
  ({ id, companyId: "company-1", title, identifier: id.toUpperCase(), status: "todo" }) as Issue;

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MyIssues />
      </QueryClientProvider>,
    );
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  api.list.mockResolvedValue([task("t1", "First unassigned")]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
});

describe("MyIssues", () => {  it("requests unassigned, active tasks with a bounded, server-sorted first page", async () => {
    await render();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(api.list).toHaveBeenCalledTimes(1);
    const [companyId, filters] = api.list.mock.calls[0]!;
    expect(companyId).toBe("company-1");
    expect(filters).toMatchObject({
      assigneeAgentId: "null",
      status: "backlog,todo,in_progress,in_review,blocked",
      sortField: "updated",
      sortDir: "desc",
      limit: 100,
      offset: 0,
    });

    // A server-first My Tasks list must never ask for the unbounded default.
    expect(filters.limit).toBeLessThan(500);
    expect(MY_ISSUES_QUERY_FILTERS.assigneeAgentId).toBe("null");
  });

  it("renders the rows the server returned, without re-filtering them client-side", async () => {
    api.list.mockResolvedValue([
      task("t1", "First unassigned"),
      task("t2", "Second unassigned"),
    ]);
    await render();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const titles = [...container.querySelectorAll("[data-task-row]")].map((row) => row.textContent);
    expect(titles).toEqual(["First unassigned", "Second unassigned"]);
  });

  it("keeps navigating when the unassigned set exceeds one page — no silent truncation", async () => {
    // A full first page promises a second page of results.
    api.list.mockResolvedValueOnce(
      Array.from({ length: 100 }, (_, index) => task(`t${index}`, `Task ${index}`)),
    ).mockResolvedValueOnce([task("t100", "Page two task")]);
    await render();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // jsdom has no IntersectionObserver, so the Load-more button is the path.
    const button = container.querySelector("button:not([disabled])");
    expect(button?.textContent).toContain("Load more tasks");
    await act(async () => {
      (button as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The second call is the next page, not a repeat of page one.
    expect(api.list).toHaveBeenCalledTimes(2);
    const [, secondFilters] = api.list.mock.calls[1]!;
    expect(secondFilters).toMatchObject({ offset: 100 });
    expect(secondFilters.limit).toBe(100);
  });

  it("resolves normally after navigating away mid-fetch and returning — no stuck spinner", async () => {
    let resolveFetch: (rows: Issue[]) => void = () => {};
    api.list.mockImplementation(
      () => new Promise<Issue[]>((resolve) => { resolveFetch = resolve; }),
    );

    // Mount, then navigate away before the in-flight page settles.
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MyIssues />
        </QueryClientProvider>,
      );
    });
    expect(api.list).toHaveBeenCalledTimes(1);
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    // The coalescing GET aborts once every caller is gone.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // Return to the view: the query re-runs and this time completes.
    api.list.mockResolvedValue([task("t1", "Back again")]);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MyIssues />
        </QueryClientProvider>,
      );
    });
    expect(api.list).toHaveBeenCalledTimes(2);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    // Settling the abandoned first promise must not corrupt the fresh page.
    resolveFetch([task("abandoned", "Abandoned page")]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const titles = [...container.querySelectorAll("[data-task-row]")].map((row) => row.textContent);
    expect(titles).toEqual(["Back again"]);
  });
});
