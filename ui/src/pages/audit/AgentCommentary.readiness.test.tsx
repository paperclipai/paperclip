// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { AgentCommentary } from "./AgentCommentary";

const state = vi.hoisted(() => ({
  listCommentary: vi.fn(),
  listAgents: vi.fn(),
  usePageContentReady: vi.fn(),
}));

vi.mock("@/api/agentCommentary", () => ({
  agentCommentaryApi: {
    list: (...args: unknown[]) => state.listCommentary(...args),
    get: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => state.listAgents(...args),
  },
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

describe("AgentCommentary page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let connectivity: ConnectivityStore;

  beforeEach(() => {
    state.listCommentary.mockReset();
    state.listAgents.mockReset();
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

  it("marks ready once commentary messages resolve without waiting for slow agents roster", async () => {
    const messagesDeferred = deferred<{ items: unknown[]; total: number }>();
    const agentsDeferred = deferred<Agent[]>();
    state.listCommentary.mockReturnValue(messagesDeferred.promise);
    state.listAgents.mockReturnValue(agentsDeferred.promise);

    await renderNode(<AgentCommentary companyId="company-1" />);
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    messagesDeferred.resolve({ items: [], total: 0 });
    await flush();

    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);
  });

  it("stays unready while offline reconnecting without data, marks ready on error, and disables gate when empty", async () => {
    state.listAgents.mockResolvedValue([]);
    state.listCommentary.mockRejectedValueOnce(new ApiError("Service unavailable", 503, null));
    connectivity.setBrowserOnline(false);

    await renderNode(<AgentCommentary companyId="company-1" />);
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([false, null, { enabled: true }]);

    connectivity.setBrowserOnline(true);
    connectivity.reportSuccess();
    state.listCommentary.mockRejectedValueOnce(new ApiError("Internal error", 500, null));
    await queryClient.resetQueries({ queryKey: ["agent-commentary"] });
    await flush();
    expect(state.usePageContentReady.mock.calls.at(-1)).toEqual([true, null, { enabled: true }]);

    await renderNode(<AgentCommentary companyId="" />);
    expect(state.usePageContentReady.mock.calls.at(-1)?.[2]).toEqual({ enabled: false });
  });
});
