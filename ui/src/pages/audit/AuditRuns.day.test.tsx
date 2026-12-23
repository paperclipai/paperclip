// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ConnectivityProvider, createConnectivityStore } from "@/lib/connectivity";
import { AuditRuns } from "./AuditRuns";

const state = vi.hoisted(() => ({ listHeartbeats: vi.fn() }));

vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [] } }));
vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: { list: (...args: unknown[]) => state.listHeartbeats(...args) },
}));
vi.mock("@/hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useSearchParams: () => [new URLSearchParams("runDay=2026-03-02"), vi.fn()] as const,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function run(id: string, createdAt: string) {
  return {
    id,
    agentId: "agent-1",
    status: "succeeded",
    invocationSource: "on_demand",
    createdAt: new Date(createdAt),
  };
}

describe("AuditRuns day filter", () => {
  it("lists only the runs of the day in the URL and loads the largest page", async () => {
    state.listHeartbeats.mockResolvedValue([
      run("aaaaaaaa-run", "2026-03-02T09:00:00.000Z"),
      run("bbbbbbbb-run", "2026-03-03T09:00:00.000Z"),
    ]);
    const container = document.createElement("div");
    const root = createRoot(container);
    const connectivity = createConnectivityStore({ probe: async () => ({ reachable: true }) });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });

    await act(async () => {
      root.render(
        <ConnectivityProvider store={connectivity}>
          <QueryClientProvider client={queryClient}>
            <AuditRuns companyId="company-1" />
          </QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
    }

    expect(container.textContent).toContain("aaaaaaaa");
    expect(container.textContent).not.toContain("bbbbbbbb");
    expect(container.textContent).toContain("Day: 2026-03-02");
    expect(state.listHeartbeats.mock.calls[0]?.[2]).toBe(200);

    await act(async () => root.unmount());
    connectivity.dispose();
    queryClient.clear();
  });
});
