import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import {
  CLOUD_INFERENCE_STATUS_STALE_TIME_MS,
  cloudInferenceStatusQueryOptions,
} from "./cloud-inference-status-query";
import {
  COMPANY_AGENTS_STALE_TIME_MS,
  companyAgentsListQueryOptions,
} from "./company-agents-query";

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  listAgents: vi.fn(),
}));

vi.mock("@/api/cloud-inference", () => ({
  cloudInferenceApi: {
    getStatus: mocks.getStatus,
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: mocks.listAgents,
  },
}));

describe("cloudInferenceStatusQueryOptions and companyAgentsListQueryOptions", () => {
  beforeEach(() => {
    mocks.getStatus.mockReset();
    mocks.listAgents.mockReset();
  });

  it("uses canonical cloudInference.status key with 30s staleTime, disabled window focus refetch, and immediate invalidation", async () => {
    mocks.getStatus.mockResolvedValue({ enabled: true, status: "active" });
    const client = new QueryClient();
    const opts = cloudInferenceStatusQueryOptions("company-1");

    expect(opts.queryKey).toEqual(queryKeys.cloudInference.status("company-1"));
    expect(opts.staleTime).toBe(CLOUD_INFERENCE_STATUS_STALE_TIME_MS);
    expect(opts.staleTime).toBe(30_000);
    expect(opts.refetchOnWindowFocus).toBe(false);

    await client.fetchQuery(opts);
    await client.fetchQuery(opts);
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);

    await client.invalidateQueries({ queryKey: queryKeys.cloudInference.status("company-1") });
    await client.fetchQuery(opts);
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it("supports custom staleTime override on cloudInferenceStatusQueryOptions", () => {
    const opts = cloudInferenceStatusQueryOptions("company-1", { staleTime: 120_000 });
    expect(opts.staleTime).toBe(120_000);
    expect(opts.refetchOnWindowFocus).toBe(false);
  });

  it("uses canonical agents.list key with 60s staleTime, disabled window focus refetch, and immediate invalidation", async () => {
    mocks.listAgents.mockResolvedValue([{ id: "agent-1", name: "Ada" }]);
    const client = new QueryClient();
    const opts = companyAgentsListQueryOptions("company-1");

    expect(opts.queryKey).toEqual(queryKeys.agents.list("company-1"));
    expect(opts.staleTime).toBe(COMPANY_AGENTS_STALE_TIME_MS);
    expect(opts.staleTime).toBe(60_000);
    expect(opts.refetchOnWindowFocus).toBe(false);

    await client.fetchQuery(opts);
    await client.fetchQuery(opts);
    expect(mocks.listAgents).toHaveBeenCalledTimes(1);

    await client.invalidateQueries({ queryKey: queryKeys.agents.list("company-1") });
    await client.fetchQuery(opts);
    expect(mocks.listAgents).toHaveBeenCalledTimes(2);
    client.clear();
  });
});
