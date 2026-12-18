// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRootShellQueryDefaults } from "@/lib/root-shell-query-defaults";
import { ProfileSettings } from "./ProfileSettings";

const state = vi.hoisted(() => ({
  getSession: vi.fn(),
  updateProfile: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: () => state.getSession(),
    updateProfile: (input: unknown) => state.updateProfile(input),
  },
}));

vi.mock("@/api/assets", () => ({
  assetsApi: {
    uploadImage: vi.fn(),
  },
}));

vi.mock("@/hooks/useAccountBoundMutation", () => ({
  useAccountBoundMutation: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme Co" },
  }),
}));

vi.mock("@/components/InboxAgentPolicyControl", () => ({
  InboxAgentPolicyControl: () => <div data-testid="inbox-agent-policy-control" />,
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

const sampleSession = {
  session: { id: "session-1", userId: "user-1" },
  user: { id: "user-1", name: "Alice", email: "alice@example.com", image: null },
};

describe("ProfileSettings page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    onlineManager.setOnline(true);
    state.getSession.mockReset();
    state.updateProfile.mockReset();
    state.usePageContentReady.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    applyRootShellQueryDefaults(queryClient);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    onlineManager.setOnline(true);
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("signals ready once session settles and preserves production 2-minute cache default beyond 30s", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const request = deferred<typeof sampleSession>();
    state.getSession.mockReturnValue(request.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ProfileSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      request.resolve(sampleSession);
      await request.promise;
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Alice");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });

    now += 60_000;
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ProfileSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.getSession).toHaveBeenCalledTimes(1);
  });

  it("stays unready while paused offline without cached data", async () => {
    onlineManager.setOnline(false);
    state.getSession.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ProfileSettings />
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
  });

  it("signals ready when session query settles in a non-transient error", async () => {
    state.getSession.mockRejectedValue(new Error("session unavailable"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ProfileSettings />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });
});
