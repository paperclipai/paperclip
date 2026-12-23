// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import type { AuditActionRecord } from "@/api/audit";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { queryKeys } from "@/lib/queryKeys";
import { AuditFeed } from "./AuditFeed";
import { AuditFeed as ProductionAuditFeed } from "./AuditFeed.production";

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

function sampleAuditAction(id: string): AuditActionRecord {
  return {
    id,
    companyId: "company-1",
    actorType: "agent",
    actorId: "agent-1",
    action: "issue.updated",
    entityType: "issue",
    entityId: "issue-1",
    agentId: "agent-1",
    runId: null,
    responsibleUserId: null,
    details: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    entity: { issue: null, comment: null, document: null },
  };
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
    if (!store) {
      store = createConnectivityStore({
        probe: async () => ({ reachable: true, retryAfterMs: null }),
        browserOnline: true,
      });
    }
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

  it("aborts the superseded in-flight request signal when switching filters", async () => {
    const firstPending = new Promise<never>(() => {});
    const getSpy = vi
      .spyOn(api, "get")
      .mockImplementationOnce(() => firstPending)
      .mockResolvedValueOnce({
        items: [],
        nextCursor: null,
        accessTier: "full",
      });

    const client = await renderFeed(<AuditFeed companyId="company-1" mode="all" hideHeader />);

    expect(getSpy).toHaveBeenCalledTimes(1);
    const [firstPath, firstOptions] = getSpy.mock.calls[0]!;
    expect(firstPath).toBe("/companies/company-1/audit/agent-actions?actorScope=all&limit=50");
    expect(firstOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(firstOptions?.signal?.aborted).toBe(false);

    // Switch scope while the first request is still pending; TanStack Query should abort the old signal.
    await act(async () => {
      root.render(
        <ConnectivityProvider store={store}>
          <QueryClientProvider client={client}>
            <AuditFeed companyId="company-1" mode="agents" hideHeader />
          </QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
    await flushReact();

    expect(firstOptions?.signal?.aborted).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(2);
    const [secondPath, secondOptions] = getSpy.mock.calls[1]!;
    expect(secondPath).toBe("/companies/company-1/audit/agent-actions?actorScope=agents&limit=50");
    expect(secondOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(secondOptions?.signal?.aborted).toBe(false);
  });

  it("requests the next cursor once when clicking Load more without duplicating page 1", async () => {
    const getSpy = vi
      .spyOn(api, "get")
      .mockResolvedValueOnce({
        items: [sampleAuditAction("act-1")],
        nextCursor: "cursor-2",
        accessTier: "full",
      })
      .mockResolvedValueOnce({
        items: [sampleAuditAction("act-2")],
        nextCursor: null,
        accessTier: "full",
      });

    await renderFeed(<AuditFeed companyId="company-1" mode="all" hideHeader />);
    expect(getSpy).toHaveBeenCalledTimes(1);

    const loadMoreButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Load more",
    );
    expect(loadMoreButton).toBeTruthy();

    await act(async () => {
      loadMoreButton!.click();
    });
    await flushReact();

    expect(getSpy).toHaveBeenCalledTimes(2);
    const [secondPath, secondOptions] = getSpy.mock.calls[1]!;
    expect(secondPath).toBe("/companies/company-1/audit/agent-actions?actorScope=all&cursor=cursor-2&limit=50");
    expect(secondOptions?.signal).toBeInstanceOf(AbortSignal);
  });

  it("does not refetch feed, agents, userDirectory, or boardAccess on window focus or immediate remount within staleTime", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({
      items: [],
      nextCursor: "cursor-2",
      accessTier: "full",
    });

    const client = await renderFeed(<AuditFeed companyId="company-1" mode="all" hideHeader />);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(listAgentsMock).toHaveBeenCalledTimes(1);
    expect(listAgentsMock).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(listUserDirectoryMock).toHaveBeenCalledTimes(1);
    expect(listUserDirectoryMock).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(getCurrentBoardAccessMock).toHaveBeenCalledTimes(1);

    const boardAccessQuery = client.getQueryCache().find({
      queryKey: queryKeys.access.currentBoardAccess,
    });
    expect(
      (boardAccessQuery?.options as { refetchOnWindowFocus?: boolean } | undefined)
        ?.refetchOnWindowFocus,
    ).toBe(false);

    await act(() => {
      root.unmount();
    });
    await renderFeed(<AuditFeed companyId="company-1" mode="all" hideHeader />, client);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(listAgentsMock).toHaveBeenCalledTimes(1);
    expect(listUserDirectoryMock).toHaveBeenCalledTimes(1);
    expect(getCurrentBoardAccessMock).toHaveBeenCalledTimes(1);

    await client.invalidateQueries({
      queryKey: queryKeys.agents.list("company-1"),
      refetchType: "none",
    });
    await client.invalidateQueries({
      queryKey: queryKeys.access.companyUserDirectory("company-1"),
      refetchType: "none",
    });
    await client.invalidateQueries({
      queryKey: queryKeys.access.currentBoardAccess,
      refetchType: "none",
    });
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await flushReact();
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(listAgentsMock).toHaveBeenCalledTimes(1);
    expect(listUserDirectoryMock).toHaveBeenCalledTimes(1);
    expect(getCurrentBoardAccessMock).toHaveBeenCalledTimes(1);
  });

  it("disables Load more and prevents aborting an in-flight refetch", async () => {
    let resolveRefetch: ((value: { items: AuditActionRecord[]; nextCursor: string | null; accessTier: "full" }) => void) | undefined;
    const getSpy = vi
      .spyOn(api, "get")
      .mockResolvedValueOnce({
        items: [sampleAuditAction("act-1")],
        nextCursor: "cursor-2",
        accessTier: "full",
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefetch = resolve;
          }),
      )
      .mockResolvedValueOnce({
        items: [sampleAuditAction("act-2")],
        nextCursor: null,
        accessTier: "full",
      });

    const client = await renderFeed(<AuditFeed companyId="company-1" mode="all" hideHeader />);
    expect(getSpy).toHaveBeenCalledTimes(1);

    const findLoadMoreButton = () =>
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Load more",
      );

    expect(findLoadMoreButton()?.disabled).toBe(false);

    let refetchPromise: Promise<void> | undefined;
    await act(async () => {
      refetchPromise = client.refetchQueries({
        queryKey: queryKeys.audit.agentActions("company-1", { actorScope: "all" }),
      });
    });
    await flushReact();

    expect(getSpy).toHaveBeenCalledTimes(2);
    const refetchSignal = getSpy.mock.calls[1]?.[1]?.signal;
    expect(refetchSignal).toBeInstanceOf(AbortSignal);
    expect(refetchSignal?.aborted).toBe(false);

    const loadMoreDuringRefetch = findLoadMoreButton();
    expect(loadMoreDuringRefetch).toBeTruthy();
    expect(loadMoreDuringRefetch?.disabled).toBe(true);

    await act(async () => {
      loadMoreDuringRefetch!.click();
    });
    await flushReact();
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(refetchSignal?.aborted).toBe(false);

    await act(async () => {
      resolveRefetch?.({
        items: [sampleAuditAction("act-1")],
        nextCursor: "cursor-2",
        accessTier: "full",
      });
      await refetchPromise;
    });
    await flushReact();

    const loadMoreAfterRefetch = findLoadMoreButton();
    expect(loadMoreAfterRefetch?.disabled).toBe(false);
    await act(async () => {
      loadMoreAfterRefetch!.click();
    });
    await flushReact();

    expect(getSpy).toHaveBeenCalledTimes(3);
    expect(getSpy.mock.calls[2]?.[0]).toBe(
      "/companies/company-1/audit/agent-actions?actorScope=all&cursor=cursor-2&limit=50",
    );
  });

  it("keeps AuditFeed.production on a single cached fetch with AbortSignal forwarding and refetchOnWindowFocus disabled", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({
      items: [],
      nextCursor: null,
      accessTier: "full",
    });

    const client = await renderFeed(<ProductionAuditFeed companyId="company-1" mode="all" hideHeader />);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy.mock.calls[0]?.[0]).toBe(
      "/companies/company-1/audit/agent-actions?actorScope=all&limit=50",
    );
    expect(getSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(listAgentsMock).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(listUserDirectoryMock).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const feedQuery = client.getQueryCache().find({
      queryKey: queryKeys.audit.agentActions("company-1", { actorScope: "all" }),
    });
    expect(feedQuery?.observers[0]?.options.staleTime).toBe(30_000);
    expect(feedQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    await act(() => {
      root.unmount();
    });
    await renderFeed(<ProductionAuditFeed companyId="company-1" mode="all" hideHeader />, client);
    expect(getSpy).toHaveBeenCalledTimes(1);
  });
});
