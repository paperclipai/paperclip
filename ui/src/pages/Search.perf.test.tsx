// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate as useRouterNavigate } from "react-router-dom";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanySearchResponse } from "@paperclipai/shared";
import { api } from "@/api/client";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { Search } from "./Search";

const setBreadcrumbsMock = vi.hoisted(() => vi.fn());
const openNewIssueMock = vi.hoisted(() => vi.fn());

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "TST" },
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: openNewIssueMock }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("../components/search/SearchFilterBar", () => ({
  SearchFilterBar: () => <div data-testid="mock-search-filter-bar" />,
}));

vi.mock("../components/search/SearchFilterChips", () => ({
  SearchFilterChips: () => null,
}));

vi.mock("../components/search/SearchFilterSheet", () => ({
  SearchFilterSheet: () => null,
  SearchFilterSheetTrigger: () => null,
}));

vi.mock("../components/search/SearchResultRow", () => ({
  SearchResultRow: ({ result }: { result: { id: string; title?: string } }) => (
    <div data-testid={`result-${result.id}`}>{result.title ?? result.id}</div>
  ),
}));

vi.mock("../components/search/ZeroResultsRecovery", () => ({
  ZeroResultsRecovery: () => <div data-testid="zero-results-recovery" />,
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

async function flushReact() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
}

function makeSearchResponse(overrides: Partial<CompanySearchResponse> = {}): CompanySearchResponse {
  return {
    query: "performance",
    normalizedQuery: "performance",
    scope: "all",
    sort: "relevance",
    limit: 20,
    offset: 0,
    hasMore: false,
    zeroResults: null,
    filterOptionCounts: {
      status: {},
      priority: {},
      assigneeAgentId: {},
      projectId: {},
      labelId: {},
      updatedWithin: {},
    } as unknown as CompanySearchResponse["filterOptionCounts"],
    results: [
      {
        type: "issue",
        id: "issue-1",
        score: 1,
        href: "/TST/issues/TST-1",
        title: "Performance tuning",
        snippet: "Performance tuning",
        issue: {
          id: "issue-1",
          identifier: "TST-1",
          title: "Performance tuning",
          status: "in_progress",
          priority: "high",
        },
      } as unknown as CompanySearchResponse["results"][number],
    ],
    countsByType: {
      issue: 12,
      comment: 5,
      document: 3,
      artifact: 2,
      agent: 1,
      project: 0,
    },
    ...overrides,
  };
}

describe("Search page scope tab dedup and preserved counts", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ConnectivityStore;
  let routerNavigate: ReturnType<typeof useRouterNavigate> | null = null;

  function RouterProbe() {
    routerNavigate = useRouterNavigate();
    return null;
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    container.remove();
    store?.dispose();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function renderSearch(initialEntry = "/TST/search?q=performance", existingClient?: QueryClient) {
    store = createConnectivityStore({
      probe: async () => ({ reachable: true, retryAfterMs: null }),
      browserOnline: true,
    });
    const client = existingClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[initialEntry]}>
          <ConnectivityProvider store={store}>
            <QueryClientProvider client={client}>
              <RouterProbe />
              <Routes>
                <Route path="/:companyPrefix/search" element={<Search />} />
              </Routes>
            </QueryClientProvider>
          </ConnectivityProvider>
        </MemoryRouter>,
      );
    });
    await flushReact();
    return client;
  }

  function clickTab(labelPrefix: string) {
    const tab = Array.from(container.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.trim().startsWith(labelPrefix),
    ) as HTMLElement | undefined;
    expect(tab).toBeTruthy();
    tab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    tab!.click();
  }

  function readTabBadge(labelPrefix: string): string | null {
    const tab = Array.from(container.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.trim().startsWith(labelPrefix),
    );
    return tab?.textContent?.replace(/\s+/g, " ").trim() ?? null;
  }

  it("fires exactly 1x GET /search per scope tab click and preserves sibling tab counts on a 0-hit Projects tab", async () => {
    const searchCalls: Array<{ path: string; signal?: AbortSignal }> = [];
    vi.spyOn(api, "get").mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path.includes("/search")) {
        searchCalls.push({ path, signal: options?.signal });
        if (path.includes("scope=projects")) {
          return Promise.resolve(
            makeSearchResponse({
              results: [],
              countsByType: { project: 0 } as CompanySearchResponse["countsByType"],
            }),
          );
        }
        if (path.includes("scope=agents")) {
          return Promise.resolve(
            makeSearchResponse({
              countsByType: { agent: 1 } as CompanySearchResponse["countsByType"],
            }),
          );
        }
        if (path.includes("scope=issues")) {
          return Promise.resolve(
            makeSearchResponse({
              countsByType: { issue: 12 } as CompanySearchResponse["countsByType"],
            }),
          );
        }
        return Promise.resolve(makeSearchResponse());
      }
      if (path.includes("/auth/get-session")) {
        return Promise.resolve(null);
      }
      return Promise.resolve([]);
    });

    await renderSearch();

    // Initial load: 1x scope=all search request with AbortSignal.
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]!.path).toBe("/companies/company-1/search?q=performance&scope=all&limit=20");
    expect(searchCalls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(readTabBadge("All")).toBe("All23");
    expect(readTabBadge("Tasks")).toBe("Tasks12");
    expect(readTabBadge("Projects")).toBe("Projects0");

    // Click Projects (0 hits): must fire exactly 1x request AND preserve sibling tab counts!
    await act(async () => {
      clickTab("Projects");
    });
    await flushReact();

    expect(searchCalls).toHaveLength(2);
    expect(searchCalls[1]!.path).toBe("/companies/company-1/search?q=performance&scope=projects&limit=20");
    expect(searchCalls[1]!.signal?.aborted).toBe(false);
    expect(readTabBadge("All")).toBe("All23");
    expect(readTabBadge("Tasks")).toBe("Tasks12");
    expect(readTabBadge("Comments")).toBe("Comments5");
    expect(readTabBadge("Documents")).toBe("Documents3");
    expect(readTabBadge("Artifacts")).toBe("Artifacts2");
    expect(readTabBadge("Agents")).toBe("Agents1");
    expect(readTabBadge("Projects")).toBe("Projects0");

    // Click Agents -> Tasks: 1x GET each, zero duplicates.
    await act(async () => {
      clickTab("Agents");
    });
    await flushReact();
    expect(searchCalls).toHaveLength(3);
    expect(searchCalls[2]!.path).toBe("/companies/company-1/search?q=performance&scope=agents&limit=20");

    await act(async () => {
      clickTab("Tasks");
    });
    await flushReact();
    expect(searchCalls).toHaveLength(4);
    expect(searchCalls[3]!.path).toBe("/companies/company-1/search?q=performance&scope=issues&limit=20");
    expect(readTabBadge("All")).toBe("All23");
    expect(readTabBadge("Tasks")).toBe("Tasks12");
  });

  it("keeps the create task button through a refetch but hides it for a pending scope", async () => {
    const empty = makeSearchResponse({
      results: [],
      countsByType: { issue: 0, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 },
    });
    const pending = new Promise<never>(() => {});
    let searches = 0;
    vi.spyOn(api, "get").mockImplementation(async (path: string) => {
      if (path.includes("/search")) return ++searches === 1 ? empty : pending;
      return path.includes("/auth/get-session") ? null : [];
    });

    const client = await renderSearch();
    const createButton = () => Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Create task from this query",
    );
    const button = createButton();
    expect(button).toBeDefined();

    await act(() => {
      button!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      void client.invalidateQueries({ queryKey: ["company-search"] });
    });
    await flushReact();
    expect(searches).toBe(2);
    expect(createButton()).toBe(button);
    await act(() => button!.click());
    expect(openNewIssueMock).toHaveBeenCalledExactlyOnceWith({ title: "performance" });

    await act(() => clickTab("Tasks"));
    await flushReact();
    expect(searches).toBe(3);
    expect(createButton()).toBeUndefined();
  });

  it("aborts superseded in-flight search request on scope switch and skips focus/remount refetches within staleTime", async () => {
    const searchCalls: Array<{ path: string; signal?: AbortSignal }> = [];
    const pendingFirst = new Promise<never>(() => {});
    let searchCount = 0;

    vi.spyOn(api, "get").mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path.includes("/search")) {
        searchCalls.push({ path, signal: options?.signal });
        searchCount += 1;
        if (searchCount === 1) return pendingFirst;
        return Promise.resolve(makeSearchResponse());
      }
      if (path.includes("/auth/get-session")) return Promise.resolve(null);
      return Promise.resolve([]);
    });

    const client = await renderSearch();
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(searchCalls[0]!.signal?.aborted).toBe(false);

    await act(async () => {
      clickTab("Tasks");
    });
    await flushReact();

    expect(searchCalls[0]!.signal?.aborted).toBe(true);
    expect(searchCalls).toHaveLength(2);
    expect(searchCalls[1]!.signal?.aborted).toBe(false);

    // Focus toggle must not trigger a refetch.
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flushReact();
    expect(searchCalls).toHaveLength(2);

    // Remounting with warm QueryClient within staleTime (60s) must not refetch.
    await act(() => {
      root.unmount();
    });
    await renderSearch("/TST/search?q=performance&scope=issues", client);
    expect(searchCalls).toHaveLength(2);
  });

  it("restores query and scope together on Back navigation without firing a transient mismatched request", async () => {
    const searchCalls: string[] = [];
    vi.spyOn(api, "get").mockImplementation((path: string) => {
      if (path.includes("/search")) {
        searchCalls.push(path);
        return Promise.resolve(makeSearchResponse());
      }
      if (path.includes("/auth/get-session")) return Promise.resolve(null);
      return Promise.resolve([]);
    });

    await renderSearch("/TST/search?q=alpha");
    expect(searchCalls).toEqual(["/companies/company-1/search?q=alpha&scope=all&limit=20"]);

    // Switch to Tasks (pushes history entry ?q=alpha&scope=issues).
    await act(async () => {
      clickTab("Tasks");
    });
    await flushReact();
    expect(searchCalls).toEqual([
      "/companies/company-1/search?q=alpha&scope=all&limit=20",
      "/companies/company-1/search?q=alpha&scope=issues&limit=20",
    ]);

    // Simulate typing "beta" (updates committedQuery + replaces URL to ?q=beta&scope=issues).
    const input = container.querySelector('input[aria-label="Search query"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      nativeSetter?.call(input, "beta");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await new Promise((resolve) => window.setTimeout(resolve, 300));
    await flushReact();
    expect(searchCalls).toEqual([
      "/companies/company-1/search?q=alpha&scope=all&limit=20",
      "/companies/company-1/search?q=alpha&scope=issues&limit=20",
      "/companies/company-1/search?q=beta&scope=issues&limit=20",
    ]);

    // Navigate Back to ?q=alpha (scope=all): must NOT fire a transient request for q=beta&scope=all!
    await act(async () => {
      routerNavigate?.(-1);
    });
    await flushReact();
    expect(searchCalls.some((path) => path.includes("q=beta") && path.includes("scope=all"))).toBe(false);
    expect(input.value).toBe("alpha");
  });

  it("flushes search immediately on Enter without waiting for the debounce timer", async () => {
    const searchCalls: string[] = [];
    vi.spyOn(api, "get").mockImplementation((path: string) => {
      if (path.includes("/search")) {
        searchCalls.push(path);
        return Promise.resolve(makeSearchResponse());
      }
      if (path.includes("/auth/get-session")) return Promise.resolve(null);
      return Promise.resolve([]);
    });

    await renderSearch("/TST/search");
    expect(searchCalls).toEqual([]);

    const input = container.querySelector('input[aria-label="Search query"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      nativeSetter?.call(input, "instant");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Press Enter right away (well before the 120ms debounce window).
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flushReact();
    expect(searchCalls).toEqual(["/companies/company-1/search?q=instant&scope=all&limit=20"]);
  });
});
