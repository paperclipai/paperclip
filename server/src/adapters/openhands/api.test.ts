import { describe, expect, it } from "vitest";
import { createOpenHandsApi, isOpenHandsHttpError } from "./api.js";

describe("openhands api", () => {
  it("sends requests through the injected fetch with the session key", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const api = createOpenHandsApi({
      host: "http://127.0.0.1:8000/",
      apiKey: "session-key",
      fetch: async (url, init) => {
        requests.push({ url, init });
        return new Response(JSON.stringify({ items: [], next_page_id: null }), { status: 200 });
      },
    });
    const page = await api.searchEvents("conv 1", { limit: 100, sort_order: "TIMESTAMP", timestamp__gte: "2026-01-01" });
    expect(page.items).toEqual([]);
    expect(requests[0]!.url).toBe(
      "http://127.0.0.1:8000/api/conversations/conv%201/events/search?limit=100&sort_order=TIMESTAMP&timestamp__gte=2026-01-01",
    );
    expect((requests[0]!.init.headers as Record<string, string>)["X-Session-API-Key"]).toBe("session-key");
    expect(requests[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("raises an HTTP error with the server detail", async () => {
    const api = createOpenHandsApi({
      host: "http://127.0.0.1:8000",
      fetch: async () => new Response(JSON.stringify({ detail: "Conversation not found" }), { status: 404, statusText: "Not Found" }),
    });
    const err = await api.getConversation("missing").catch((error: unknown) => error);
    expect(isOpenHandsHttpError(err)).toBe(true);
    expect(err).toMatchObject({ status: 404, detail: "Conversation not found" });
  });

  it("aborts a request when the caller signal fires", async () => {
    const controller = new AbortController();
    const api = createOpenHandsApi({
      host: "http://127.0.0.1:8000",
      fetch: (_url, init) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });
    const pending = api.getConversation("conv", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
  });
});
