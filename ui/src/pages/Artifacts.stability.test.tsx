// @vitest-environment jsdom

import { useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { api } from "@/api/client";
import type { CompanyArtifact } from "@/api/artifacts";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { Artifacts } from "./Artifacts";

let initialSearchParams = new URLSearchParams("groupBy=none");
let v1Enabled = false;
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());
const setSearchParamsCalls: string[] = [];

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: v1Enabled }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useSearchParams: () => {
    const [params, setParams] = useState(() => new URLSearchParams(initialSearchParams));
    const update = (updater: URLSearchParams | ((prev: URLSearchParams) => URLSearchParams)) => {
      setParams((prev) => {
        const next = new URLSearchParams(typeof updater === "function" ? updater(prev) : updater);
        setSearchParamsCalls.push(next.toString());
        return next;
      });
    };
    return [params, update] as const;
  },
}));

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

function sampleArtifact(id: string): CompanyArtifact {
  return {
    id,
    source: "work_product",
    mediaKind: "image",
    title: `Artifact ${id}`,
    previewText: null,
    contentType: "image/png",
    contentPath: `/files/${id}.png`,
    openPath: `/files/${id}.png`,
    downloadPath: `/files/${id}.png?download=1`,
    issue: { id: "issue-1", identifier: "TST-1", title: "Demo task" },
    project: { id: "proj-1", name: "Demo Project" },
    createdByAgent: { id: "agent-1", name: "Builder" },
    updatedAt: "2026-06-01T00:00:00.000Z",
    href: `/issues/TST-1#work-product-${id}`,
  };
}

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  callback: IntersectionObserverCallback;
  observed: Element[] = [];
  disconnected = false;

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }

  observe(element: Element) {
    this.observed.push(element);
  }

  unobserve() {}

  disconnect() {
    this.disconnected = true;
  }

  triggerIntersecting() {
    this.callback(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

describe("Artifacts infinite query stability", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ConnectivityStore;

  beforeEach(() => {
    initialSearchParams = new URLSearchParams("groupBy=none");
    v1Enabled = false;
    setSearchParamsCalls.length = 0;
    MockIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    container.remove();
    store?.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function renderArtifacts(existingClient?: QueryClient) {
    store = createConnectivityStore({
      probe: async () => ({ reachable: true, retryAfterMs: null }),
      browserOnline: true,
    });
    const client = existingClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <ConnectivityProvider store={store}>
          <QueryClientProvider client={client}>
            <Artifacts />
          </QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
    await flushReact();
    return client;
  }

  it("aborts the superseded in-flight request signal when switching kind filters", async () => {
    const firstPending = new Promise<never>(() => {});
    const getSpy = vi
      .spyOn(api, "get")
      .mockImplementationOnce(() => firstPending)
      .mockResolvedValueOnce({
        artifacts: [sampleArtifact("img-1")],
        nextCursor: null,
      });

    await renderArtifacts();

    expect(getSpy).toHaveBeenCalledTimes(1);
    const [firstPath, firstOptions] = getSpy.mock.calls[0]!;
    expect(firstPath).toBe("/companies/company-1/artifacts?scope=library&limit=30");
    expect(firstOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(firstOptions?.signal?.aborted).toBe(false);

    // Switch kind filter to Images while the initial request is still pending.
    const imagesButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Images",
    );
    expect(imagesButton).toBeTruthy();

    await act(async () => {
      imagesButton!.click();
    });
    await flushReact();

    expect(firstOptions?.signal?.aborted).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(2);
    const [secondPath, secondOptions] = getSpy.mock.calls[1]!;
    expect(secondPath).toBe("/companies/company-1/artifacts?kind=image&scope=library&limit=30");
    expect(secondOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(secondOptions?.signal?.aborted).toBe(false);
  });

  it("does not refetch on window focus or immediate remount within staleTime", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({
      artifacts: [sampleArtifact("a-1")],
      nextCursor: "cursor-2",
    });

    const client = await renderArtifacts();
    expect(getSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flushReact();
    expect(getSpy).toHaveBeenCalledTimes(1);

    await act(() => {
      root.unmount();
    });
    await renderArtifacts(client);
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("loads the next cursor on intersection when idle, and disconnects IntersectionObserver while isFetching", async () => {
    let resolveRefetch: ((value: unknown) => void) | undefined;
    const refetchPromise = new Promise((resolve) => {
      resolveRefetch = resolve;
    });
    const getSpy = vi
      .spyOn(api, "get")
      .mockResolvedValueOnce({
        artifacts: [sampleArtifact("a-1")],
        nextCursor: "cursor-2",
      })
      .mockResolvedValueOnce({
        artifacts: [sampleArtifact("a-2")],
        nextCursor: "cursor-3",
      })
      .mockImplementationOnce(() => refetchPromise);

    const client = await renderArtifacts();
    expect(getSpy).toHaveBeenCalledTimes(1);
    const activeBeforeIntersect = MockIntersectionObserver.instances.filter((obs) => !obs.disconnected);
    expect(activeBeforeIntersect).toHaveLength(1);

    // Intersecting while idle triggers exactly one next-page fetch with cursor-2.
    await act(async () => {
      activeBeforeIntersect[0]!.triggerIntersecting();
    });
    await flushReact();
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(getSpy.mock.calls[1]![0]).toBe("/companies/company-1/artifacts?scope=library&limit=30&cursor=cursor-2");

    // Trigger an active refetch (isFetching: true, isFetchingNextPage: false).
    void client.invalidateQueries({ queryKey: ["artifacts", "company-1"] });
    await flushReact();

    // While isFetching is true, no IntersectionObserver should stay armed to fire fetchNextPage.
    const activeDuringRefetch = MockIntersectionObserver.instances.filter((obs) => !obs.disconnected);
    expect(activeDuringRefetch).toHaveLength(0);
    expect(getSpy).toHaveBeenCalledTimes(3);

    resolveRefetch?.({
      artifacts: [sampleArtifact("a-1")],
      nextCursor: "cursor-2",
    });
    await flushReact();
  });

  it("performs a single atomic kind=image fetch in V1 mode without aborting on non-cancelling invalidation", async () => {
    v1Enabled = true;
    let resolveImages!: (value: unknown) => void;
    const imagesPending = new Promise((resolve) => {
      resolveImages = resolve;
    });
    const getSpy = vi
      .spyOn(api, "get")
      .mockResolvedValueOnce({
        artifacts: [sampleArtifact("all-1")],
        nextCursor: null,
      })
      .mockImplementationOnce(() => imagesPending);

    const client = await renderArtifacts();
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy.mock.calls[0]![0]).toBe("/companies/company-1/artifacts?scope=library&limit=30");

    const imagesButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Images",
    );
    expect(imagesButton).toBeTruthy();

    await act(async () => {
      imagesButton!.click();
    });
    await flushReact();

    expect(getSpy).toHaveBeenCalledTimes(2);
    const [imagesPath, imagesOptions] = getSpy.mock.calls[1]!;
    expect(imagesPath).toBe("/companies/company-1/artifacts?kind=image&scope=library&limit=30");
    expect(imagesOptions?.signal?.aborted).toBe(false);

    void client.invalidateQueries({ queryKey: ["artifacts", "company-1"] }, { cancelRefetch: false });
    await flushReact();
    expect(imagesOptions?.signal?.aborted).toBe(false);
    expect(getSpy).toHaveBeenCalledTimes(2);

    resolveImages({
      artifacts: [sampleArtifact("img-1")],
      nextCursor: null,
    });
    await flushReact();
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it("fires exactly 1x GET per tab switch across All -> Images -> Videos -> Text -> Files -> Documents and disconnects IntersectionObserver on trigger", async () => {
    v1Enabled = true;
    const getSpy = vi.spyOn(api, "get").mockImplementation((path: string) =>
      Promise.resolve({
        artifacts: [sampleArtifact(path)],
        nextCursor: path.includes("kind=image") ? "cursor-img-2" : null,
      }),
    );

    await renderArtifacts();
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy.mock.calls[0]![0]).toBe("/companies/company-1/artifacts?scope=library&limit=30");

    const tabs = [
      { label: "Images", expectedPath: "/companies/company-1/artifacts?kind=image&scope=library&limit=30" },
      { label: "Videos", expectedPath: "/companies/company-1/artifacts?kind=video&scope=library&limit=30" },
      { label: "Text", expectedPath: "/companies/company-1/artifacts?kind=text&scope=library&limit=30" },
      { label: "Files", expectedPath: "/companies/company-1/artifacts?kind=file&scope=library&limit=30" },
      { label: "Documents", expectedPath: "/companies/company-1/artifacts?kind=document&scope=library&limit=30" },
    ];

    for (let i = 0; i < tabs.length; i += 1) {
      const { label, expectedPath } = tabs[i]!;
      const button = Array.from(container.querySelectorAll("button")).find(
        (el) => el.textContent?.trim() === label,
      );
      expect(button).toBeTruthy();
      await act(async () => {
        button!.click();
      });
      await flushReact();
      expect(getSpy).toHaveBeenCalledTimes(i + 2);
      expect(getSpy.mock.calls[i + 1]![0]).toBe(expectedPath);
      expect(getSpy.mock.calls[i + 1]![1]?.signal).toBeInstanceOf(AbortSignal);
      expect(getSpy.mock.calls[i + 1]![1]?.signal?.aborted).toBe(false);

      // Verify observer disconnects immediately upon first intersection so double-callback cannot fire 2x fetchNextPage.
      if (label === "Images") {
        const active = MockIntersectionObserver.instances.filter((obs) => !obs.disconnected);
        expect(active).toHaveLength(1);
        const obs = active[0]!;
        await act(async () => {
          obs.triggerIntersecting();
        });
        expect(obs.disconnected).toBe(true);
        await flushReact();
        // Account for the single pagination fetch triggered above.
        getSpy.mockClear();
        // Reset counter baseline for remaining loop iterations by switching via remaining tabs below.
        break;
      }
    }

    // Continue remaining tab switches after Images: Videos -> Text -> Files -> Documents (1x GET each).
    const remaining = tabs.slice(1);
    for (let i = 0; i < remaining.length; i += 1) {
      const { label, expectedPath } = remaining[i]!;
      const button = Array.from(container.querySelectorAll("button")).find(
        (el) => el.textContent?.trim() === label,
      );
      expect(button).toBeTruthy();
      await act(async () => {
        button!.click();
      });
      await flushReact();
      expect(getSpy).toHaveBeenCalledTimes(i + 1);
      expect(getSpy.mock.calls[i]![0]).toBe(expectedPath);
    }

    // Clicking the already-active view must not call setSearchParams / push a duplicate history entry.
    const callsBeforeRepeat = setSearchParamsCalls.length;
    const documentsButton = Array.from(container.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Documents",
    );
    expect(documentsButton).toBeTruthy();
    await act(async () => {
      documentsButton!.click();
    });
    await flushReact();
    expect(setSearchParamsCalls.length).toBe(callsBeforeRepeat);
  });

  it("lazily loads filter options on popover open and filters artifacts by project and agent", async () => {
    v1Enabled = true;
    const getSpy = vi.spyOn(api, "get").mockImplementation((path: string) => {
      if (path === "/companies/company-1/projects?includeArchived=true") {
        return Promise.resolve([
          { id: "proj-1", name: "Alpha Project", archivedAt: null },
          { id: "proj-archived", name: "Archived Project", archivedAt: "2026-01-01T00:00:00.000Z" },
        ]);
      }
      if (path === "/companies/company-1/agents") {
        return Promise.resolve([
          { id: "agent-1", name: "Builder", status: "idle" },
          { id: "agent-old", name: "Retired", status: "terminated" },
        ]);
      }
      return Promise.resolve({
        artifacts: [sampleArtifact("filtered-1")],
        nextCursor: null,
      });
    });

    await renderArtifacts();
    // Cold load must not eagerly fetch projects or agents before the filter popover opens.
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy.mock.calls[0]![0]).toBe("/companies/company-1/artifacts?scope=library&limit=30");

    const filterTrigger = container.querySelector<HTMLButtonElement>("[data-artifacts-filter]");
    expect(filterTrigger).not.toBeNull();
    await act(async () => {
      filterTrigger!.click();
    });
    await flushReact();

    expect(getSpy.mock.calls.map((call) => call[0])).toContain("/companies/company-1/projects?includeArchived=true");
    expect(getSpy.mock.calls.map((call) => call[0])).toContain("/companies/company-1/agents");
    expect(document.body.querySelector('button[role="checkbox"][aria-label="Archived Project"]')).toBeNull();
    expect(document.body.querySelector('button[role="checkbox"][aria-label="Retired"]')).toBeNull();

    const projectCheckbox = document.body.querySelector<HTMLButtonElement>('button[role="checkbox"][aria-label="Alpha Project"]');
    expect(projectCheckbox).not.toBeNull();
    await act(async () => {
      projectCheckbox!.click();
    });
    await flushReact();

    expect(getSpy.mock.calls.at(-1)![0]).toBe(
      "/companies/company-1/artifacts?scope=library&projectId=proj-1&limit=30",
    );

    const agentCheckbox = document.body.querySelector<HTMLButtonElement>('button[role="checkbox"][aria-label="Builder"]');
    expect(agentCheckbox).not.toBeNull();
    await act(async () => {
      agentCheckbox!.click();
    });
    await flushReact();

    expect(getSpy.mock.calls.at(-1)![0]).toBe(
      "/companies/company-1/artifacts?scope=library&projectId=proj-1&agentId=agent-1&limit=30",
    );
    expect(filterTrigger!.getAttribute("aria-label")).toBe("Filter artifacts (2)");

    const clearButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.trim() === "Clear",
    );
    expect(clearButton).toBeTruthy();
    await act(async () => {
      clearButton!.click();
    });
    await flushReact();

    expect(filterTrigger!.dataset.active).toBe("false");
  });

  it("reuses warm companyProjectsQuery cache without refetching when opening the filter popover", async () => {
    v1Enabled = true;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(companyProjectsQuery("company-1", { includeArchived: true }).queryKey, [
      { id: "proj-warm", name: "Warm Sidebar Project", archivedAt: null } as Project,
    ]);

    const getSpy = vi.spyOn(api, "get").mockImplementation((path: string) => {
      if (path === "/companies/company-1/agents") {
        return Promise.resolve([{ id: "agent-1", name: "Builder", status: "idle" }]);
      }
      return Promise.resolve({
        artifacts: [sampleArtifact("warm-1")],
        nextCursor: null,
      });
    });

    await renderArtifacts(client);
    const filterTrigger = container.querySelector<HTMLButtonElement>("[data-artifacts-filter]");
    await act(async () => {
      filterTrigger!.click();
    });
    await flushReact();

    expect(getSpy.mock.calls.map((call) => call[0])).not.toContain("/companies/company-1/projects?includeArchived=true");
    expect(getSpy.mock.calls.map((call) => call[0])).not.toContain("/companies/company-1/projects");
    expect(
      document.body.querySelector('button[role="checkbox"][aria-label="Warm Sidebar Project"]'),
    ).not.toBeNull();
  });

  it("shows an error and retries when loading filter options fails", async () => {
    v1Enabled = true;
    let projectAttempts = 0;
    vi.spyOn(api, "get").mockImplementation((path: string) => {
      if (path === "/companies/company-1/projects?includeArchived=true") {
        projectAttempts += 1;
        if (projectAttempts === 1) {
          return Promise.reject(new Error("Project service unavailable"));
        }
        return Promise.resolve([{ id: "proj-1", name: "Recovered Project", archivedAt: null }]);
      }
      if (path === "/companies/company-1/agents") {
        return Promise.resolve([{ id: "agent-1", name: "Builder", status: "idle" }]);
      }
      return Promise.resolve({
        artifacts: [sampleArtifact("err-1")],
        nextCursor: null,
      });
    });

    await renderArtifacts();
    const filterTrigger = container.querySelector<HTMLButtonElement>("[data-artifacts-filter]");
    await act(async () => {
      filterTrigger!.click();
    });
    await flushReact();

    const projectsOptions = document.body.querySelector('[data-filter-options="projects"]')!;
    expect(projectsOptions.textContent).toContain("Failed to load projects.");
    expect(projectsOptions.textContent).not.toContain("No projects");

    const retryButton = Array.from(projectsOptions.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.trim() === "Retry",
    );
    expect(retryButton).toBeTruthy();

    await act(async () => {
      retryButton!.click();
    });
    await flushReact();

    expect(
      document.body.querySelector('button[role="checkbox"][aria-label="Recovered Project"]'),
    ).not.toBeNull();
  });
});
