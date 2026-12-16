// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { AuditFeed } from "./AuditFeed";

const getCurrentBoardAccessMock = vi.hoisted(() => vi.fn());
const listUserDirectoryMock = vi.hoisted(() => vi.fn());
const listAgentsMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/access")>();
  return {
    ...actual,
    accessApi: {
      getCurrentBoardAccess: () => getCurrentBoardAccessMock(),
      listUserDirectory: (...args: unknown[]) => listUserDirectoryMock(...args),
    },
  };
});

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => listAgentsMock(...args),
  },
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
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

describe("AuditFeed infinite query stability", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ConnectivityStore;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "owner",
          status: "active",
          permissionKeys: ["audit:view_agent_actions"],
        },
      ],
    });
    listAgentsMock.mockResolvedValue([]);
    listUserDirectoryMock.mockResolvedValue({ users: [] });
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    container.remove();
    store?.dispose();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function renderFeed(node: ReactNode, existingClient?: QueryClient) {
    store = createConnectivityStore({
      probe: async () => ({ reachable: true, retryAfterMs: null }),
      browserOnline: true,
    });
    const client = existingClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <ConnectivityProvider store={store}>
          <QueryClientProvider client={client}>{node}</QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
    await flushReact();
    return client;
  }

  it("forwards TanStack Query AbortSignal through auditApi.listAgentActions into api.get", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({
      items: [],
      nextCursor: null,
      accessTier: "full",
    });

    await renderFeed(<AuditFeed companyId="company-1" mode="all" hideHeader />);

    expect(getSpy).toHaveBeenCalledTimes(1);
    const [path, options] = getSpy.mock.calls[0]!;
    expect(path).toBe("/companies/company-1/audit/agent-actions?actorScope=all&limit=50");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it("does not refetch on window focus or immediate remount within staleTime", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({
      items: [],
      nextCursor: "cursor-2",
      accessTier: "full",
    });

    const client = await renderFeed(<AuditFeed companyId="company-1" mode="all" hideHeader />);
    expect(getSpy).toHaveBeenCalledTimes(1);

    // Simulate a window focus change; refetchOnWindowFocus: false + staleTime should prevent a refetch.
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flushReact();
    expect(getSpy).toHaveBeenCalledTimes(1);

    // Unmount and remount with the same QueryClient within staleTime (30s): should stay cached.
    await act(() => {
      root.unmount();
    });
    await renderFeed(<AuditFeed companyId="company-1" mode="all" hideHeader />, client);
    expect(getSpy).toHaveBeenCalledTimes(1);
  });
});
