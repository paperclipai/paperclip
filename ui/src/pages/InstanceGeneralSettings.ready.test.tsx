// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BACKUP_RETENTION } from "@paperclipai/shared";
import { InstanceGeneralSettings } from "./InstanceGeneralSettings";

const state = vi.hoisted(() => ({
  getGeneral: vi.fn(),
  updateGeneral: vi.fn(),
  getHealth: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getGeneral: () => state.getGeneral(),
    updateGeneral: (patch: unknown) => state.updateGeneral(patch),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: {
    get: () => state.getHealth(),
  },
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/hooks/useSignOut", () => ({
  useSignOut: () => ({
    mutate: vi.fn(),
    reset: vi.fn(),
    isPending: false,
    error: null,
  }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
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

const sampleGeneral = {
  censorUsernameInLogs: false,
  feedbackDataSharingPreference: "prompt" as const,
  backupRetention: DEFAULT_BACKUP_RETENTION,
};

const sampleHealth = {
  status: "ok",
  deploymentMode: "local_trusted" as const,
  deploymentExposure: "private" as const,
  authReady: true,
  bootstrapStatus: "ready" as const,
  bootstrapInviteActive: false,
  hiddenSettings: [],
};

describe("InstanceGeneralSettings page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    onlineManager.setOnline(true);
    state.getGeneral.mockReset();
    state.updateGeneral.mockReset();
    state.getHealth.mockReset();
    state.usePageContentReady.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("signals ready once general and health queries settle and reuses fresh cache across remounts", async () => {
    const generalRequest = deferred<typeof sampleGeneral>();
    const healthRequest = deferred<typeof sampleHealth>();
    state.getGeneral.mockReturnValue(generalRequest.promise);
    state.getHealth.mockReturnValue(healthRequest.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceGeneralSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    await act(async () => {
      generalRequest.resolve(sampleGeneral);
      await generalRequest.promise;
    });
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    await act(async () => {
      healthRequest.resolve(sampleHealth);
      await healthRequest.promise;
    });

    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);
    });

    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceGeneralSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.getGeneral).toHaveBeenCalledTimes(1);
    expect(state.getHealth).toHaveBeenCalledTimes(1);
  });

  it("stays unready while paused offline without cached data", async () => {
    onlineManager.setOnline(false);
    state.getGeneral.mockReturnValue(new Promise(() => {}));
    state.getHealth.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceGeneralSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);
  });

  it("signals ready when general settings fails with a non-transient error", async () => {
    state.getGeneral.mockRejectedValue(new Error("general settings unavailable"));
    state.getHealth.mockResolvedValue(sampleHealth);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceGeneralSettings />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);
    });
  });

  it("disables the page content gate when embedded inside CompanySettings", async () => {
    state.getGeneral.mockResolvedValue(sampleGeneral);
    state.getHealth.mockResolvedValue(sampleHealth);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <InstanceGeneralSettings embedded />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: false }]);
    });
  });
});
