// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockOverview = vi.hoisted(() => vi.fn());

vi.mock("../api/budgets", () => ({
  budgetsApi: {
    overview: mockOverview,
    upsertPolicy: vi.fn(),
    resolveIncident: vi.fn(),
  },
}));

import { AgentBudgetsPanel } from "./AgentBudgetsPanel";
import { queryKeys } from "../lib/queryKeys";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("AgentBudgetsPanel query hygiene", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockOverview.mockResolvedValue({
      companyId: "company-1",
      policies: [],
      activeIncidents: [],
      pausedAgentCount: 0,
      pausedProjectCount: 0,
      pendingApprovalCount: 0,
    });
  });

  afterEach(() => {
    container.remove();
    vi.clearAllMocks();
  });

  it("configures staleTime: 30_000, refetchOnWindowFocus: false, refetchInterval: 30_000, and passes AbortSignal", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);
    const agent = {
      id: "agent-1",
      name: "Atlas",
      status: "active" as const,
      pauseReason: null,
      budgetMonthlyCents: 5000,
      spentMonthlyCents: 1200,
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AgentBudgetsPanel agent={agent} companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockOverview).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        scopeType: "agent",
        scopeId: "agent-1",
        signal: expect.any(AbortSignal),
      }),
    );

    const queryKey = [...queryKeys.budgets.overview("company-1"), "agent", "agent-1"];
    const query = queryClient.getQueryCache().find({ queryKey });
    expect(query).toBeDefined();
    const observerOptions = query?.observers[0]?.options;
    expect(observerOptions?.staleTime).toBe(30_000);
    expect(observerOptions?.refetchInterval).toBe(30_000);
    expect(observerOptions?.refetchOnWindowFocus).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });
});
