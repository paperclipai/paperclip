// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CostByAgent, CostByAgentModel } from "@paperclipai/shared";
import { costsByAgentModelQueryOptions, costsByAgentQueryOptions } from "@/lib/costs-queries";
import { queryKeys } from "@/lib/queryKeys";
import { AgentCostsPanel } from "./AgentCostsPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

const mockCostsApi = vi.hoisted(() => ({
  byAgent: vi.fn(),
  byAgentModel: vi.fn(),
}));

vi.mock("@/api/costs", () => ({
  costsApi: mockCostsApi,
}));

function makeAgentRow(agentId: string, costCents: number): CostByAgent {
  return {
    agentId,
    agentName: agentId,
    agentStatus: "active",
    eventCount: 2,
    estimatedEventCount: 0,
    unpricedEventCount: 0,
    costCents,
    inputTokens: 100,
    cachedInputTokens: 20,
    outputTokens: 50,
    apiRunCount: 2,
    subscriptionRunCount: 0,
    subscriptionCachedInputTokens: 0,
    subscriptionInputTokens: 0,
    subscriptionOutputTokens: 0,
  };
}

function makeModelRow(agentId: string, model: string, costCents: number): CostByAgentModel {
  return {
    agentId,
    agentName: agentId,
    provider: "anthropic",
    biller: "anthropic",
    billingType: "metered_api",
    model,
    eventCount: 2,
    estimatedEventCount: 0,
    unpricedEventCount: 0,
    costCents,
    inputTokens: 100,
    cachedInputTokens: 20,
    outputTokens: 50,
  };
}

describe("AgentCostsPanel shared cost cache and abort propagation", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCostsApi.byAgent.mockResolvedValue([
      makeAgentRow("agent-1", 1200),
      makeAgentRow("agent-2", 3400),
    ]);
    mockCostsApi.byAgentModel.mockResolvedValue([
      makeModelRow("agent-1", "claude-sonnet-4", 1200),
      makeModelRow("agent-2", "gpt-5", 3400),
    ]);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    vi.restoreAllMocks();
  });

  it("uses shared canonical cost keys with 30s staleTime, disables refetchOnWindowFocus, forwards signal, and reuses cache across agents", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentCostsPanel agentId="agent-1" agentName="Atlas" companyId={COMPANY_ID} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("claude-sonnet-4");
    });

    expect(mockCostsApi.byAgent).toHaveBeenCalledTimes(1);
    expect(mockCostsApi.byAgent).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mockCostsApi.byAgentModel).toHaveBeenCalledTimes(1);
    expect(mockCostsApi.byAgentModel).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const byAgentQueries = client.getQueryCache().findAll({
      predicate: (query) =>
        query.queryKey[0] === "costs" &&
        query.queryKey[1] === COMPANY_ID &&
        query.queryKey[query.queryKey.length - 1] === "by-agent",
    });
    expect(byAgentQueries).toHaveLength(1);
    expect(byAgentQueries[0]?.observers[0]?.options.staleTime).toBe(30_000);
    expect(byAgentQueries[0]?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    const byAgentModelQueries = client.getQueryCache().findAll({
      predicate: (query) =>
        query.queryKey[0] === "costs" &&
        query.queryKey[1] === COMPANY_ID &&
        query.queryKey[query.queryKey.length - 1] === "by-agent-model",
    });
    expect(byAgentModelQueries).toHaveLength(1);
    expect(byAgentModelQueries[0]?.observers[0]?.options.staleTime).toBe(30_000);
    expect(byAgentModelQueries[0]?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentCostsPanel agentId="agent-2" agentName="Nova" companyId={COMPANY_ID} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("gpt-5");
    });
    expect(mockCostsApi.byAgent).toHaveBeenCalledTimes(1);
    expect(mockCostsApi.byAgentModel).toHaveBeenCalledTimes(1);
  });

  it("aborts pending cost requests when unmounted", async () => {
    let byAgentSignal: AbortSignal | undefined;
    let byAgentModelSignal: AbortSignal | undefined;
    mockCostsApi.byAgent.mockImplementation(
      (_companyId: string, _from: string | undefined, _to: string | undefined, options?: { signal?: AbortSignal }) =>
        new Promise<CostByAgent[]>((_resolve, reject) => {
          byAgentSignal = options?.signal;
          options?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        }),
    );
    mockCostsApi.byAgentModel.mockImplementation(
      (_companyId: string, _from: string | undefined, _to: string | undefined, options?: { signal?: AbortSignal }) =>
        new Promise<CostByAgentModel[]>((_resolve, reject) => {
          byAgentModelSignal = options?.signal;
          options?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentCostsPanel agentId="agent-1" agentName="Atlas" companyId={COMPANY_ID} />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(mockCostsApi.byAgent).toHaveBeenCalledTimes(1);
      expect(mockCostsApi.byAgentModel).toHaveBeenCalledTimes(1);
    });
    expect(byAgentSignal?.aborted).toBe(false);
    expect(byAgentModelSignal?.aborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
    await vi.waitFor(() => {
      expect(byAgentSignal?.aborted).toBe(true);
      expect(byAgentModelSignal?.aborted).toBe(true);
    });
  });

  it("reuses warm Costs page by-agent-model cache without refetching", async () => {
    const now = new Date();
    const mtdFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    client.setQueryData(
      [...queryKeys.costs(COMPANY_ID, mtdFrom, "mtd"), "by-agent-model"],
      [makeModelRow("agent-1", "cached-model", 500)],
      { updatedAt: Date.now() },
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentCostsPanel agentId="agent-1" agentName="Atlas" companyId={COMPANY_ID} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("cached-model");
    });
    expect(mockCostsApi.byAgent).toHaveBeenCalledTimes(1);
    expect(mockCostsApi.byAgentModel).not.toHaveBeenCalled();
  });

  it("surfaces the error alert when either byAgent or byAgentModel fails without cached data", async () => {
    mockCostsApi.byAgentModel.mockRejectedValueOnce(new Error("model breakdown failed"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentCostsPanel agentId="agent-1" agentName="Atlas" companyId={COMPANY_ID} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[role='alert']")?.textContent).toContain(
        "Atlas's costs could not be loaded",
      );
    });

    client.clear();
    mockCostsApi.byAgent.mockRejectedValueOnce(new Error("agent totals failed"));
    mockCostsApi.byAgentModel.mockResolvedValueOnce([
      makeModelRow("agent-1", "claude-sonnet-4", 1200),
    ]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentCostsPanel agentId="agent-1" agentName="Atlas" companyId={COMPANY_ID} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[role='alert']")?.textContent).toContain(
        "Atlas's costs could not be loaded",
      );
    });
  });

  it("shares by-agent and by-agent-model cache entries with Costs overview queries (1x fetch across both surfaces)", async () => {
    const now = new Date();
    const mtdFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

    await client.fetchQuery(costsByAgentQueryOptions(COMPANY_ID, mtdFrom, "mtd", mtdFrom, now.toISOString()));
    await client.fetchQuery(costsByAgentModelQueryOptions(COMPANY_ID, mtdFrom, "mtd", mtdFrom, now.toISOString()));
    expect(mockCostsApi.byAgent).toHaveBeenCalledTimes(1);
    expect(mockCostsApi.byAgentModel).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentCostsPanel agentId="agent-1" agentName="Atlas" companyId={COMPANY_ID} />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("claude-sonnet-4");
    });
    expect(mockCostsApi.byAgent).toHaveBeenCalledTimes(1);
    expect(mockCostsApi.byAgentModel).toHaveBeenCalledTimes(1);
  });
});
