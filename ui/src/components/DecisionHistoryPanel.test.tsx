// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { DecisionHistoryPanel } from "./DecisionHistoryPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  projectsList: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/api/attention", () => ({
  attentionApi: {
    history: (...args: unknown[]) => mocks.history(...args),
  },
}));
vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: (...args: unknown[]) => mocks.projectsList(...args),
  },
}));
vi.mock("@/lib/router", () => ({
  useNavigate: () => mocks.navigate,
}));

describe("DecisionHistoryPanel caching and abort propagation", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    mocks.history.mockReset();
    mocks.projectsList.mockReset();
    mocks.navigate.mockReset();
    mocks.projectsList.mockResolvedValue([]);
    mocks.history.mockResolvedValue({ items: [], nextCursor: null });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    focusManager.setFocused(undefined);
    await act(async () => root.unmount());
    container.remove();
  });

  it("reuses cached history for 60s across back-navigation remounts, skips focus refetches, refreshes on invalidation, and forwards AbortSignal", async () => {
    let nowMs = Date.parse("2026-12-15T12:00:00.000Z");
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <DecisionHistoryPanel companyId="company-1" agents={[]} />
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => expect(mocks.history).toHaveBeenCalledTimes(1));
      expect(mocks.history.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));

      // Unmount (navigate away) and remount 30s later (history.back()) -> reuses 60s cache with 0 extra fetches.
      await act(async () => {
        root.render(<QueryClientProvider client={client}><div /></QueryClientProvider>);
      });
      nowMs += 30_000;
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <DecisionHistoryPanel companyId="company-1" agents={[]} />
          </QueryClientProvider>,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(mocks.history).toHaveBeenCalledTimes(1);

      // Advance past 60s staleTime and trigger window focus -> refetchOnWindowFocus: false keeps count at 1.
      nowMs += 35_000;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(mocks.history).toHaveBeenCalledTimes(1);

      // Explicit invalidation refreshes immediately.
      await act(async () => {
        await client.invalidateQueries({ queryKey: queryKeys.attention("company-1") });
      });
      await vi.waitFor(() => expect(mocks.history).toHaveBeenCalledTimes(2));
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("debounces search typing by 200ms and clears search immediately", async () => {
    vi.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <DecisionHistoryPanel companyId="company-1" agents={[]} />
          </QueryClientProvider>,
        );
      });
      await act(async () => { await Promise.resolve(); });
      expect(mocks.history).toHaveBeenCalledTimes(1);
      expect(mocks.history.mock.calls[0]?.[1]).toMatchObject({ search: "" });

      const input = container.querySelector<HTMLInputElement>('input[aria-label="Search decision history"]');
      expect(input).not.toBeNull();
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      const typeValue = async (next: string) => {
        await act(async () => {
          setNativeValue.call(input!, next);
          input!.dispatchEvent(new Event("input", { bubbles: true }));
        });
      };

      for (const prefix of ["r", "re", "rev", "revi", "revie", "review"]) {
        await typeValue(prefix);
        await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      }
      // Still within the 200ms debounce window after the last keystroke -> no intermediate fetches.
      expect(mocks.history).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(mocks.history).toHaveBeenCalledTimes(2);
      expect(mocks.history.mock.calls[1]?.[1]).toMatchObject({ search: "review" });

      // Advance past the 60s staleTime so clearing search must trigger a fresh fetch,
      // and verify it fires immediately without waiting for the 200ms debounce.
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      await typeValue("");
      await act(async () => { await Promise.resolve(); });
      expect(mocks.history).toHaveBeenCalledTimes(3);
      expect(mocks.history.mock.calls[2]?.[1]).toMatchObject({ search: "" });
    } finally {
      vi.useRealTimers();
    }
  });
});
