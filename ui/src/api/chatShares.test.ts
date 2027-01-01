import { beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock("./client", () => ({ api: mockApi }));

import { chatSharesApi } from "./chatShares";

describe("chatSharesApi readers", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue({});
  });

  it("passes the caller's abort signal with the request for one share", async () => {
    const { signal } = new AbortController();
    await chatSharesApi.get("company-1", "share-1", { signal });

    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/chat-shares/share-1", { signal });
  });

  it("passes the caller's abort signal with the request for a page of received shares", async () => {
    const { signal } = new AbortController();
    await chatSharesApi.listReceivedPage("company-1", "2026-11-01T00:00:00.000Z", { signal });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/companies/company-1/chat-shares/received?before=2026-11-01T00%3A00%3A00.000Z",
      { signal },
    );
  });

  it("passes the caller's abort signal with the request for a page of sent shares", async () => {
    const { signal } = new AbortController();
    await chatSharesApi.listSentPage("company-1", null, { signal });

    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/chat-shares/sent", { signal });
  });
});
