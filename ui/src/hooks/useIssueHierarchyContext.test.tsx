// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { useIssueHierarchyContext } from "./useIssueHierarchyContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (id: string, parentId: string | null = null, companyId = "company-1") =>
  ({ id, parentId, companyId } as Issue);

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
  vi.restoreAllMocks();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    queryClient.clear();
  });
  container.remove();
});

describe("useIssueHierarchyContext", () => {
  it("stabilizes children query keys across reordered or duplicated matches and collapsedParents", async () => {
    const listCompactSpy = vi.spyOn(issuesApi, "listCompact").mockResolvedValue([] as never);

    function Harness({ matches, collapsedParents }: { matches: Issue[]; collapsedParents: string[] }) {
      useIssueHierarchyContext("company-1", matches, collapsedParents, true, 100);
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness matches={[task("b"), task("a"), task("b")]} collapsedParents={["p2", "p1", "p2"]} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(listCompactSpy).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness matches={[task("a"), task("b")]} collapsedParents={["p1", "p2"]} />
        </QueryClientProvider>,
      );
    });

    // Give React Query a tick to confirm no duplicate refetch fires.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(listCompactSpy).toHaveBeenCalledTimes(1);
  });

  it("aborts in-flight hierarchy requests and halts subsequent BFS waves on unmount", async () => {
    const signals: AbortSignal[] = [];
    let waveCount = 0;

    vi.spyOn(issuesApi, "listCompact").mockImplementation((_companyId, params, options) => {
      if (options?.signal) signals.push(options.signal);
      if (params?.parentIds) {
        waveCount += 1;
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve([task(`child-wave-${waveCount}`, params.parentIds![0])] as never);
          }, 50);
        });
      }
      return new Promise(() => {});
    });

    function Harness({ matches }: { matches: Issue[] }) {
      useIssueHierarchyContext("company-1", matches, [], true, 100);
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness matches={[task("root", "ancestor-1")]} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(signals.length).toBeGreaterThanOrEqual(2);
    });
    expect(signals.every((s) => !s.aborted)).toBe(true);

    await act(async () => {
      root.unmount();
    });

    await vi.waitFor(() => {
      expect(signals.every((s) => s.aborted)).toBe(true);
    });

    // Wait past the mock timer to ensure wave 2 never starts after abort.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(waveCount).toBe(1);
  });
});
