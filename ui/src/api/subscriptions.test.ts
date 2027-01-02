import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./client";
import { subscriptionsApi } from "./subscriptions";

vi.mock("./client", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
  },
}));

describe("subscriptionsApi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards AbortSignal options on subscriptionsApi.report", async () => {
    const controller = new AbortController();
    vi.mocked(api.get).mockResolvedValueOnce({ accounts: [] } as never);

    await subscriptionsApi.report("comp-1", "2026-10-01", "2026-10-08", {
      signal: controller.signal,
    });

    expect(api.get).toHaveBeenCalledWith(
      "/companies/comp-1/costs/subscriptions?from=2026-10-01&to=2026-10-08",
      { signal: controller.signal },
    );
  });

  it("uses period=all when no date bounds are provided and forwards RequestOptions", async () => {
    const controller = new AbortController();
    vi.mocked(api.get).mockResolvedValueOnce({ accounts: [] } as never);

    await subscriptionsApi.report("comp-1", undefined, undefined, {
      signal: controller.signal,
    });

    expect(api.get).toHaveBeenCalledWith(
      "/companies/comp-1/costs/subscriptions?period=all",
      { signal: controller.signal },
    );
  });

  it("sends empty body for automatic refresh and { manual: true } for manual refresh", async () => {
    vi.mocked(api.post).mockResolvedValue({ status: "accepted" } as never);

    await subscriptionsApi.refresh("comp-1");
    expect(api.post).toHaveBeenNthCalledWith(
      1,
      "/companies/comp-1/costs/subscriptions/refresh",
      {},
    );

    await subscriptionsApi.refresh("comp-1", { manual: true });
    expect(api.post).toHaveBeenNthCalledWith(
      2,
      "/companies/comp-1/costs/subscriptions/refresh",
      { manual: true },
    );
  });
});
