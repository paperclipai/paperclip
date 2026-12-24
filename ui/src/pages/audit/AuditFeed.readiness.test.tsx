// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, BoardBootstrapSession } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { queryKeys } from "@/lib/queryKeys";
import { AuditFeed } from "./AuditFeed";
import { AuditRuns } from "./AuditRuns";
import { AgentCommentary } from "./AgentCommentary";

const state = vi.hoisted(() => ({
  listAgentActions: vi.fn(),
  listAgents: vi.fn(),
  listUserDirectory: vi.fn(),
  getCurrentBoardAccess: vi.fn(),
  listHeartbeats: vi.fn(),
  listCommentary: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("@/api/audit", () => ({
  auditApi: {
    listAgentActions: (...args: unknown[]) => state.listAgentActions(...args),
    exportAgentActionsCsv: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => state.listAgents(...args),
  },
}));

vi.mock("@/api/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/access")>();
  return {
    ...actual,
    accessApi: {
      ...actual.accessApi,
      getCurrentBoardAccess: () => state.getCurrentBoardAccess(),
      listUserDirectory: (...args: unknown[]) => state.listUserDirectory(...args),
    },
  };
});

vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: {
    list: (...args: unknown[]) => state.listHeartbeats(...args),
  },
}));

vi.mock("@/api/agentCommentary", () => ({
  agentCommentaryApi: {
    list: (...args: unknown[]) => state.listCommentary(...args),
    get: vi.fn(),
  },
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useSearchParams: () => [new URLSearchParams(), vi.fn()] as const,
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

function seedBoardAccess(client: QueryClient, isInstanceAdmin = true) {
  const now = Date.now();
  const session: BoardBootstrapSession = {
    session: { id: "sess-1", userId: "user-1" },
    user: { id: "user-1", email: "user@example.test", name: "User", image: null },
    sentryDsn: null,
    boardBootstrap: {
      userId: "user-1",
      companies: [],
      boardAccess: {
        userId: "user-1",
        isInstanceAdmin,
        companyIds: ["company-1"],
      },
    },
  };
  client.setQueryData(queryKeys.auth.session, session, { updatedAt: now });
  client.setQueryData(
    [...queryKeys.access.currentBoardAccess, "user-1"],
    isInstanceAdmin
      ? session.boardBootstrap!.boardAccess
      : {
          userId: "user-1",
          isInstanceAdmin: false,
          companyIds: ["company-1"],
          memberships: [],
        },
    { updatedAt: now },
  );
}

describe("AuditFeed page content readiness and shared agent roster cache", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let connectivity: ConnectivityStore;

  beforeEach(() => {
    state.listAgentActions.mockReset();
    state.listAgents.mockReset();
    state.listUserDirectory.mockReset();
    state.getCurrentBoardAccess.mockReset();
    state.listHeartbeats.mockReset();
    state.listCommentary.mockReset();
    state.usePageContentReady.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    connectivity = createConnectivityStore({
      probe: async () => ({ reachable: true }),
    });
    seedBoardAccess(queryClient, true);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    connectivity.dispose();
    queryClient.clear();
    container.remove();
  });

  async function renderNode(node: ReactNode) {
    await act(async () => {
      root.render(
        <ConnectivityProvider store={connectivity}>
          <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
  }

  async function flush() {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
    }
  }

  it("marks ready once agent-actions resolves without waiting on slow agents or userDirectory", async () => {
    const feedDeferred = deferred<{ items: unknown[]; nextCursor: null; accessTier: "full" }>();
    const agentsDeferred = deferred<Agent[]>();
    const usersDeferred = deferred<{ users: unknown[] }>();
    state.listAgentActions.mockReturnValue(feedDeferred.promise);
    state.listAgents.mockReturnValue(agentsDeferred.promise);
    state.listUserDirectory.mockReturnValue(usersDeferred.promise);

    await renderNode(<AuditFeed companyId="company-1" />);
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    feedDeferred.resolve({ items: [], nextCursor: null, accessTier: "full" });
    await flush();

    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);
  });

  it("stays unready while offline reconnecting without data and marks ready on non-transient error or upsell", async () => {
    state.listAgents.mockResolvedValue([]);
    state.listUserDirectory.mockResolvedValue({ users: [] });
    state.listAgentActions.mockRejectedValueOnce(new ApiError("Service unavailable", 503, null));
    connectivity.setBrowserOnline(false);

    await renderNode(<AuditFeed companyId="company-1" />);
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    connectivity.setBrowserOnline(true);
    connectivity.reportSuccess();
    state.listAgentActions.mockRejectedValueOnce(new ApiError("Internal error", 500, null));
    await queryClient.resetQueries({ queryKey: ["audit"] });
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);

    seedBoardAccess(queryClient, false);
    await renderNode(<AuditFeed companyId="company-1" lockedAgentId="agent-1" />);
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);

    await renderNode(<AuditFeed companyId="" />);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: false });
  });

  it("reuses warm companyAgentsQuery cache across Activity, Runs, and Commentary past 30s and refetches after 60s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = new Date("2026-07-01T12:00:00.000Z");
      vi.setSystemTime(start);
      seedBoardAccess(queryClient, true);
      state.listAgents.mockResolvedValue([{ id: "agent-1", name: "Builder" } as Agent]);
      state.listUserDirectory.mockResolvedValue({ users: [] });
      state.listAgentActions.mockResolvedValue({ items: [], nextCursor: null, accessTier: "full" });
      state.listHeartbeats.mockResolvedValue([]);
      state.listCommentary.mockResolvedValue({ items: [], total: 0 });

      await renderNode(<AuditFeed companyId="company-1" />);
      await flush();
      expect(state.listAgents).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date(start.getTime() + 45_000));
      await renderNode(<AuditRuns companyId="company-1" />);
      await flush();
      expect(state.listAgents).toHaveBeenCalledTimes(1);

      await renderNode(<AgentCommentary companyId="company-1" />);
      await flush();
      expect(state.listAgents).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date(start.getTime() + 65_000));
      await renderNode(<AuditRuns companyId="company-1" />);
      await flush();
      expect(state.listAgents).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays unready during pending privileged boardAccess, mode fallback, and mixed-tier downgrade recovery", async () => {
    const boardAccessDeferred = deferred<{
      userId: string;
      isInstanceAdmin: boolean;
      companyIds: string[];
      memberships: unknown[];
    }>();
    queryClient.clear();
    state.getCurrentBoardAccess.mockReturnValue(boardAccessDeferred.promise);
    state.listAgents.mockResolvedValue([]);
    state.listUserDirectory.mockResolvedValue({ users: [] });
    state.listAgentActions.mockResolvedValue({ items: [], nextCursor: null, accessTier: "basic" });

    const onModeChange = vi.fn();
    await renderNode(<AuditFeed companyId="company-1" mode="agents" onModeChange={onModeChange} />);
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    boardAccessDeferred.resolve({
      userId: "user-1",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [],
    });
    await flush();
    expect(onModeChange).toHaveBeenCalledWith("all");
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    await renderNode(<AuditFeed companyId="company-1" mode="all" onModeChange={onModeChange} />);
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);

    const recoveryDeferred = deferred<{ items: unknown[]; nextCursor: null; accessTier: "basic" }>();
    state.listAgentActions.mockReturnValue(recoveryDeferred.promise);
    queryClient.setQueryData(
      queryKeys.audit.agentActions("company-1", {
        actorScope: "all",
        agentId: undefined,
        runId: undefined,
        responsibleUserId: undefined,
        action: undefined,
        entityType: undefined,
        entityId: undefined,
        from: undefined,
        to: undefined,
      }),
      {
        pages: [
          { items: [], nextCursor: "c1", accessTier: "full" },
          { items: [], nextCursor: null, accessTier: "basic" },
        ],
        pageParams: [null, "c1"],
      },
    );
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    recoveryDeferred.resolve({ items: [], nextCursor: null, accessTier: "basic" });
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);
  });
});
