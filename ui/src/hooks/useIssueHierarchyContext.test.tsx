// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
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
  it("reuses the combined rows until either side of the hierarchy changes", async () => {
    const key = queryKeys.issues.list("company-1");
    const ancestorKey = [...key, "hierarchy-index-ancestors", ["parent"]];
    const childKey = [...key, "hierarchy-index-children", ["match"], [], 500];
    const children = Array.from({ length: 400 }, (_, index) => task(`child-${index}`, "match"));
    queryClient.setQueryData(ancestorKey, [task("parent")]);
    queryClient.setQueryData(childKey, { issues: children, hasMore: false });

    let rows: Issue[] = [];
    function Harness() {
      rows = useIssueHierarchyContext("company-1", [task("match", "parent")], [], true, 500).issues;
      return null;
    }
    const render = () => act(async () => {
      root.render(<QueryClientProvider client={queryClient}><Harness /></QueryClientProvider>);
    });

    await render();
    expect(rows).toEqual([task("parent"), ...children]);
    const initial = rows;
    await render();
    expect(rows).toBe(initial);

    queryClient.setQueryData(ancestorKey, []);
    await render();
    expect(rows).toEqual(children);
    queryClient.setQueryData(childKey, { issues: [task("new", "match")], hasMore: false });
    await render();
    expect(rows).toEqual([task("new", "match")]);
  });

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

  it("canonicalizes large reordered duplicate task lists in linear render work without duplicate refetches", async () => {
    const distinctCount = 400;
    const collapsedCount = 200;
    const listCompactSpy = vi.spyOn(issuesApi, "listCompact").mockResolvedValue([] as never);

    let fieldReads = 0;
    const maxLinearReads = distinctCount * 12;
    const makeTrackedTask = (id: string, parentId: string | null): Issue => {
      const item = { companyId: "company-1" } as Issue;
      Object.defineProperty(item, "id", {
        enumerable: true,
        get() {
          fieldReads += 1;
          if (fieldReads > maxLinearReads) {
            throw new Error(`Hierarchy canonicalization exceeded linear bound (${fieldReads} > ${maxLinearReads})`);
          }
          return id;
        },
      });
      Object.defineProperty(item, "parentId", {
        enumerable: true,
        get() {
          fieldReads += 1;
          if (fieldReads > maxLinearReads) {
            throw new Error(`Hierarchy canonicalization exceeded linear bound (${fieldReads} > ${maxLinearReads})`);
          }
          return parentId;
        },
      });
      return item;
    };

    const baseMatches = Array.from({ length: distinctCount }, (_, index) =>
      makeTrackedTask(`issue-${String(index).padStart(4, "0")}`, null),
    );
    // Include duplicates and out-of-order entries on first render.
    const initialMatches = [
      ...baseMatches.slice(200),
      ...baseMatches.slice(0, 200),
      ...baseMatches.slice(0, 50),
    ];
    const baseCollapsed = Array.from({ length: collapsedCount }, (_, index) =>
      `issue-${String(index).padStart(4, "0")}`,
    );
    const initialCollapsed = [
      ...baseCollapsed.slice(100),
      ...baseCollapsed.slice(0, 100),
      ...baseCollapsed.slice(0, 25),
    ];

    function Harness({ matches, collapsedParents }: { matches: Issue[]; collapsedParents: string[] }) {
      useIssueHierarchyContext("company-1", matches, collapsedParents, true, 500);
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness matches={initialMatches} collapsedParents={initialCollapsed} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(listCompactSpy).toHaveBeenCalled();
    });
    const callsAfterFirstRender = listCompactSpy.mock.calls.length;

    // Re-render with freshly sliced copies (new array references, identical elements).
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness matches={initialMatches.slice()} collapsedParents={initialCollapsed.slice()} />
        </QueryClientProvider>,
      );
    });

    // Re-render with the exact same IDs in reverse order and without duplicates.
    const reorderedMatches = [...baseMatches].reverse();
    const reorderedCollapsed = [...baseCollapsed].reverse();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Harness matches={reorderedMatches} collapsedParents={reorderedCollapsed} />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(listCompactSpy).toHaveBeenCalledTimes(callsAfterFirstRender);
    expect(fieldReads).toBeGreaterThanOrEqual(distinctCount * 2);
    expect(fieldReads).toBeLessThanOrEqual(maxLinearReads);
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
