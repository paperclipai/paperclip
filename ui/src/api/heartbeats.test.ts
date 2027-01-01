import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock("./client", () => ({
  api: mockApi,
}));

import { heartbeatsApi } from "./heartbeats";
import {
  createTenantSessionRecoveryCoordinator,
  tenantSessionRecovery,
} from "@/lib/tenant-session-recovery";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("heartbeatsApi.cancel", () => {
  it("sends an uncorrelated Stop so a run still waiting in line can be stopped", async () => {
    // Correlated Stop (cancellationRequestId) is only for native runs; the
    // server rejects it for a queued legacy run. Task Stop must not send it.
    mockApi.post.mockReset();
    mockApi.post.mockResolvedValue({ id: "waiting-run", status: "cancelled" });
    await expect(heartbeatsApi.cancel("waiting-run")).resolves.toMatchObject({ status: "cancelled" });
    expect(mockApi.post).toHaveBeenCalledWith("/heartbeat-runs/waiting-run/cancel", {});
  });
});

describe("heartbeatsApi.list", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue([]);
  });

  it("requests summary rows for hot-path history consumers", async () => {
    await heartbeatsApi.list("company-1", undefined, 200, { summary: true });

    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/heartbeat-runs?limit=200&summary=true");
  });

  it("bounds an omitted limit for agent history consumers", async () => {
    await heartbeatsApi.list("company-1", "agent-1");
    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/heartbeat-runs?agentId=agent-1&limit=200");
  });

  it("keeps full row requests as the default for run-history screens", async () => {
    await heartbeatsApi.list("company-1", "agent-1", 25);

    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/heartbeat-runs?agentId=agent-1&limit=25");
  });

  it("forwards positive offset and AbortSignal when provided", async () => {
    const controller = new AbortController();
    await heartbeatsApi.list("company-1", undefined, 50, {
      summary: true,
      offset: 50,
      signal: controller.signal,
    });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/companies/company-1/heartbeat-runs?limit=50&offset=50&summary=true",
      { signal: controller.signal },
    );

    mockApi.get.mockReset();
    await heartbeatsApi.list("company-1", undefined, 50, {
      summary: true,
      offset: 0,
    });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/companies/company-1/heartbeat-runs?limit=50&summary=true",
    );
  });
});

describe("heartbeatsApi.liveRunsForCompany", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue([]);
  });

  it("keeps the legacy numeric minCount signature", async () => {
    await heartbeatsApi.liveRunsForCompany("company-1", 4);

    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/live-runs?minCount=4");
  });

  it("passes minCount and limit options to the company live-runs endpoint", async () => {
    await heartbeatsApi.liveRunsForCompany("company-1", { minCount: 50, limit: 50 });

    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/live-runs?minCount=50&limit=50");
  });

  it("requests distinct task cards before the server applies the dashboard limit", async () => {
    await heartbeatsApi.liveRunsForCompany("company-1", { minCount: 4, limit: 4, distinctTasks: true });

    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/live-runs?minCount=4&limit=4&distinctTasks=true");
  });
});

describe("heartbeatsApi issue live-run signal forwarding", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue([]);
  });

  it("omits options when undefined and forwards AbortSignal when provided", async () => {
    await heartbeatsApi.liveRunsForIssue("ABC-123");
    expect(mockApi.get).toHaveBeenLastCalledWith("/issues/ABC-123/live-runs");

    const controller = new AbortController();
    await heartbeatsApi.liveRunsForIssue("ABC-123", { signal: controller.signal });
    expect(mockApi.get).toHaveBeenLastCalledWith("/issues/ABC-123/live-runs", { signal: controller.signal });

    await heartbeatsApi.activeRunForIssue("ABC-123");
    expect(mockApi.get).toHaveBeenLastCalledWith("/issues/ABC-123/active-run");

    await heartbeatsApi.activeRunForIssue("ABC-123", { signal: controller.signal });
    expect(mockApi.get).toHaveBeenLastCalledWith("/issues/ABC-123/active-run", { signal: controller.signal });
  });
});

describe("heartbeatsApi.downloadProviderTrace", () => {
  it("initiates tenant-session recovery for a direct trace download", async () => {
    const reload = vi.fn();
    const recovery = createTenantSessionRecoveryCoordinator(reload);
    vi.spyOn(tenantSessionRecovery, "recoverIfNeeded").mockImplementation(recovery.recoverIfNeeded);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "tenant_session_required" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    ));

    const request = heartbeatsApi.downloadProviderTrace("run-1");
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));

    let settled = false;
    void request.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
  });
});
