import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("./client", () => ({
  api: mockApi,
  detachInflightGet: vi.fn(),
}));

import {
  __recentEffectiveProfilesCacheSizeForTests,
  clearEffectiveProfilesForAgentCache,
  toolsApi,
} from "./tools";

describe("toolsApi.listActivity", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue({ events: [], nextCursor: null });
  });

  it("uses the omitted-window contract for all-time activity", async () => {
    await toolsApi.listActivity("company-1", { window: "all", limit: 50 });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/tool-gateway/audit?companyId=company-1&limit=50",
    );
  });

  it("sends bounded activity windows explicitly", async () => {
    await toolsApi.listActivity("company-1", { window: "30d", limit: 50 });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/tool-gateway/audit?companyId=company-1&window=30d&limit=50",
    );
  });
});

describe("toolsApi.getEffectiveProfilesForAgent coalescing and cleanup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearEffectiveProfilesForAgentCache();
    mockApi.get.mockReset();
    mockApi.put.mockReset();
  });

  afterEach(() => {
    clearEffectiveProfilesForAgentCache();
    vi.useRealTimers();
  });

  it("coalesces back-to-back summary reads within 750ms and frees expired entries from memory", async () => {
    const payload = {
      agentId: "agent-1",
      profiles: [],
      entries: [],
      bindings: [],
      allowedTools: [],
      allowedToolNames: [],
      installedConnections: [],
    };
    mockApi.get.mockResolvedValue(payload);

    const first = await toolsApi.getEffectiveProfilesForAgent("company-1", "agent-1");
    const second = await toolsApi.getEffectiveProfilesForAgent("company-1", "agent-1");
    expect(first).toEqual(payload);
    expect(second).toEqual(payload);
    expect(mockApi.get).toHaveBeenCalledTimes(1);
    expect(__recentEffectiveProfilesCacheSizeForTests()).toBe(1);

    vi.advanceTimersByTime(751);
    expect(__recentEffectiveProfilesCacheSizeForTests()).toBe(0);

    await toolsApi.getEffectiveProfilesForAgent("company-1", "agent-1");
    expect(mockApi.get).toHaveBeenCalledTimes(2);
  });

  it("bounds retained entries and clears immediately on mutations or fresh reads", async () => {
    mockApi.get.mockImplementation(async (path: string) => ({ path }));
    mockApi.put.mockResolvedValue({ connectionId: "conn-1", installs: [] });

    for (let i = 0; i < 24; i += 1) {
      await toolsApi.getEffectiveProfilesForAgent("company-1", `agent-${i}`);
    }
    expect(__recentEffectiveProfilesCacheSizeForTests()).toBeLessThanOrEqual(16);

    await toolsApi.getEffectiveProfilesForAgent("company-1", "agent-fresh", { fresh: true });
    await toolsApi.putConnectionInstalls("conn-1", []);
    expect(__recentEffectiveProfilesCacheSizeForTests()).toBe(0);
  });
});
