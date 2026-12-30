// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REFETCH_INTERVAL_MS, useThrottledRefetch } from "./useThrottledRefetch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useThrottledRefetch", () => {
  let root: Root;
  let updatedAt: number;
  const refetch = vi.fn(async () => {
    updatedAt = Date.now();
  });

  function Probe({ value }: { value: string }) {
    useThrottledRefetch(value, refetch, updatedAt);
    return null;
  }
  const show = (value: string) => act(() => root.render(<Probe value={value} />));
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
    refetch.mockClear();
    updatedAt = Date.now();
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it("does not read again while the key stays the same", async () => {
    show("a");
    await pass(REFETCH_INTERVAL_MS * 3);
    expect(refetch).not.toHaveBeenCalled();
  });

  it("reads at once when the last read is old", async () => {
    show("a");
    await pass(REFETCH_INTERVAL_MS * 3);
    show("b");
    await pass(0);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("joins a burst of changes into one read after the last change", async () => {
    show("a");
    for (const value of ["b", "c", "d", "e"]) {
      show(value);
      await pass(100);
    }
    expect(refetch).not.toHaveBeenCalled();
    await pass(REFETCH_INTERVAL_MS);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("keeps reading at the interval while changes never stop", async () => {
    show("a");
    for (let index = 0; index < 60; index += 1) {
      show(`change-${index}`);
      await pass(100);
    }
    expect(refetch).toHaveBeenCalledTimes(3);
  });
});
