// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instanceExperimentalSettingsSchema } from "@paperclipai/shared";
import { applyLiveEventFreeQueryDefaults } from "@/lib/live-reconcile";
import { InstanceExperimentalSettings } from "./InstanceExperimentalSettings";

const state = vi.hoisted(() => ({
  getExperimental: vi.fn(),
  updateExperimental: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: (options?: unknown) => state.getExperimental(options),
    updateExperimental: (patch: unknown) => state.updateExperimental(patch),
  },
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: new Set<string>(), loaded: true }),
}));

vi.mock("../lib/worktree-branding", () => ({
  getWorktreeInstanceId: () => null,
  isWorktreeRuntime: () => false,
}));

vi.mock("@/components/UiRefreshSetting", () => ({
  UiRefreshSetting: () => <div data-testid="ui-refresh-setting" />,
}));

vi.mock("@/components/ClassicWorkspaceSetting", () => ({
  ClassicWorkspaceSetting: () => <div data-testid="classic-workspace-setting" />,
}));

vi.mock("@/hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean) => state.usePageContentReady(ready),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("InstanceExperimentalSettings page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    onlineManager.setOnline(true);
    state.getExperimental.mockReset();
    state.updateExperimental.mockReset();
    state.usePageContentReady.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    applyLiveEventFreeQueryDefaults(queryClient);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    onlineManager.setOnline(true);
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("signals ready once experimental settings settle and preserves production 5-minute cache default beyond 30s", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const request = deferred<ReturnType<typeof instanceExperimentalSettingsSchema.parse>>();
    state.getExperimental.mockReturnValue(request.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      request.resolve(instanceExperimentalSettingsSchema.parse({}));
      await request.promise;
    });

    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    now += 60_000;
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.getExperimental).toHaveBeenCalledTimes(1);
  });

  it("stays unready while paused offline without cached data", async () => {
    onlineManager.setOnline(false);
    state.getExperimental.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
  });

  it("signals ready when experimental settings fails with a non-transient error", async () => {
    state.getExperimental.mockRejectedValue(new Error("experimental settings unavailable"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceExperimentalSettings />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });
});
