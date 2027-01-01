import { afterEach, describe, expect, it, vi } from "vitest";
import { isApiFetchNetworkFailure } from "@/lib/api-fetch-network-failure";
import { announcementsApi } from "./announcements";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("announcementsApi", () => {
  it("marks a network failure so the browser monitor can drop a leaked copy", async () => {
    const failure = new TypeError("Failed to fetch");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(failure));

    await expect(announcementsApi.current(new AbortController().signal)).rejects.toBe(failure);
    expect(isApiFetchNetworkFailure(failure)).toBe(true);
  });
});
