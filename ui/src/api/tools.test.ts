import { beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
}));

vi.mock("./client", () => ({
  api: mockApi,
  detachInflightGet: vi.fn(),
}));

import { toolsApi } from "./tools";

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

describe("toolsApi permissions view and agent-scoped policies", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue({ connections: [], policies: [] });
  });

  it("keeps default listConnections unchanged and appends ?view=permissions when requested", async () => {
    const controller = new AbortController();

    await toolsApi.listConnections("company-1");
    expect(mockApi.get).toHaveBeenLastCalledWith("/companies/company-1/tools/connections");

    await toolsApi.listConnections("company-1", { view: "permissions", signal: controller.signal });
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/companies/company-1/tools/connections?view=permissions",
      { signal: controller.signal },
    );
  });

  it("keeps default listPolicies unchanged and appends ?agentId=... when requested", async () => {
    const controller = new AbortController();

    await toolsApi.listPolicies("company-1");
    expect(mockApi.get).toHaveBeenLastCalledWith("/companies/company-1/tools/policies");

    await toolsApi.listPolicies("company-1", { agentId: "agent-1", signal: controller.signal });
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/companies/company-1/tools/policies?agentId=agent-1",
      { signal: controller.signal },
    );
  });
});
