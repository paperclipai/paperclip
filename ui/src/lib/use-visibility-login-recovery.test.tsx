// @vitest-environment jsdom

import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useVisibilityLoginRecovery } from "./use-visibility-login-recovery";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Harness(props: Parameters<typeof useVisibilityLoginRecovery>[0]) {
  useVisibilityLoginRecovery(props);
  return null;
}

describe("useVisibilityLoginRecovery", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) flushSync(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  function mount(props: Parameters<typeof useVisibilityLoginRecovery>[0]) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root!.render(<Harness {...props} />));
  }

  function fireVisible() {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("auto-retries when a suspended tab returns and refetch discovers timed_out", async () => {
    const onRetry = vi.fn();
    const onRefetch = vi.fn(async () => ({ data: { status: "timed_out" } }));
    mount({
      active: true,
      sessionActive: true,
      sessionId: "sess-1",
      autoRefreshOnExpiry: true,
      expired: false,
      canRetry: false,
      retrying: false,
      onRefetch,
      onRetry,
    });

    fireVisible();
    await Promise.resolve();
    await Promise.resolve();

    expect(onRefetch).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledOnce();

    // Second visibility change for the same session does not loop.
    fireVisible();
    await Promise.resolve();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("auto-retries immediately when already expired on return", () => {
    const onRetry = vi.fn();
    const onRefetch = vi.fn(async () => ({ data: { status: "timed_out" } }));
    mount({
      active: true,
      sessionActive: false,
      sessionId: "sess-2",
      autoRefreshOnExpiry: true,
      expired: true,
      canRetry: true,
      retrying: false,
      onRefetch,
      onRetry,
    });

    fireVisible();
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onRefetch).not.toHaveBeenCalled();
  });
});
