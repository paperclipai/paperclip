// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import type { CompanyArtifact } from "@/api/artifacts";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { Artifacts } from "./Artifacts";

let currentSearchParams = new URLSearchParams();
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

vi.mock("@/hooks/useArtifactsV1Enabled", () => ({
  useArtifactsV1Enabled: () => ({ enabled: false }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useSearchParams: () => [
    currentSearchParams,
    (updater: URLSearchParams | ((prev: URLSearchParams) => URLSearchParams)) => {
      currentSearchParams = typeof updater === "function" ? updater(currentSearchParams) : updater;
    },
  ],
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
    currentSearchParams = new URLSearchParams("groupBy=none");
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

  it("forwards TanStack Query AbortSignal through artifactsApi.list into api.get", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({
      artifacts: [sampleArtifact("a-1")],
      nextCursor: null,
    });

    await renderArtifacts();

    expect(getSpy).toHaveBeenCalledTimes(1);
    const [path, options] = getSpy.mock.calls[0]!;
    expect(path).toBe("/companies/company-1/artifacts?limit=30");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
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

  it("disconnects IntersectionObserver while a query refetch is in flight (isFetching)", async () => {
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
      .mockImplementationOnce(() => refetchPromise);

    const client = await renderArtifacts();
    expect(getSpy).toHaveBeenCalledTimes(1);
    const activeBeforeRefetch = MockIntersectionObserver.instances.filter((obs) => !obs.disconnected);
    expect(activeBeforeRefetch).toHaveLength(1);

    // Trigger an active refetch (isFetching: true, isFetchingNextPage: false).
    void client.invalidateQueries({ queryKey: ["artifacts", "company-1"] });
    await flushReact();

    // While isFetching is true, no IntersectionObserver should stay armed to fire fetchNextPage.
    const activeDuringRefetch = MockIntersectionObserver.instances.filter((obs) => !obs.disconnected);
    expect(activeDuringRefetch).toHaveLength(0);

    resolveRefetch?.({
      artifacts: [sampleArtifact("a-1")],
      nextCursor: "cursor-2",
    });
    await flushReact();
  });
});
