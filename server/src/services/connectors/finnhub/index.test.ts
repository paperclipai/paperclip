import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  FINNHUB_API_URL,
  FINNHUB_METHOD,
  FINNHUB_TOOLS,
  finnhubClient,
  finnhubRisk,
  isCurrentFinnhubCatalogEntry,
  isFinnhubConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Finnhub REST connector", () => {
  it("matches only host-pinned Finnhub connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "finnhub",
        connectionMethodKey: FINNHUB_METHOD,
        url: FINNHUB_API_URL,
      },
    };
    expect(isFinnhubConnection(valid)).toBe(true);
    expect(
      isFinnhubConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "finnhub",
          connectionMethodKey: FINNHUB_METHOD,
          url: `${FINNHUB_API_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isFinnhubConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "finnhub",
          connectionMethodKey: FINNHUB_METHOD,
          url: "https://evil.example/api/v1",
        },
      }),
    ).toBe(false);
    expect(isFinnhubConnection({ transport: "mcp_remote", config: valid.config })).toBe(false);

    const registered = restConnectorFor(valid);
    expect(registered?.sourceTemplateKey).toBe("finnhub");

    expect(FINNHUB_TOOLS).toHaveLength(7);
    for (const tool of FINNHUB_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = finnhubRisk(tool.name);
      expect(riskLevel).toBe("read");
      expect(
        isCurrentFinnhubCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(finnhubRisk("finnhub_unknown")).toBe("destructive");
  });

  it("sends X-Finnhub-Token on the wire and executes probe plus all 7 read tools", async () => {
    const calls: Array<{ url: string; token: string | null; auth: string | null }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        token: headers.get("X-Finnhub-Token"),
        auth: headers.get("Authorization"),
      });

      if (url === `${FINNHUB_API_URL}/stock/market-status?exchange=US`) {
        return jsonResponse({ exchange: "US", holiday: null, isOpen: false, session: null, t: 1797148693, timezone: "America/New_York" });
      }
      if (url === `${FINNHUB_API_URL}/quote?symbol=AAPL`) {
        return jsonResponse({ c: 338.65, d: -2.78, dp: -0.8142, h: 342.35, l: 338.15, o: 341.42, pc: 341.43, t: 1797022800 });
      }
      if (url === `${FINNHUB_API_URL}/stock/profile2?symbol=AAPL`) {
        return jsonResponse({ ticker: "AAPL", name: "Apple Inc.", country: "US", currency: "USD", exchange: "NASDAQ", finnhubIndustry: "Technology" });
      }
      if (url === `${FINNHUB_API_URL}/search?q=apple&exchange=US`) {
        return jsonResponse({ count: 1, result: [{ symbol: "AAPL", displaySymbol: "AAPL", description: "Apple Inc.", type: "Common Stock" }] });
      }
      if (url === `${FINNHUB_API_URL}/company-news?symbol=AAPL&from=2026-12-01&to=2026-12-13`) {
        return jsonResponse([{ id: 101, category: "company", datetime: 1797131812, headline: "Apple update", source: "Reuters", summary: "Details", url: "https://example.com/news", related: "AAPL" }]);
      }
      if (url === `${FINNHUB_API_URL}/news?category=general&minId=500`) {
        return jsonResponse([
          { id: 503, category: "business", datetime: 1797131900, headline: "Newest item", source: "Reuters", summary: "Summary", url: "https://example.com/m3", related: "" },
          { id: 502, category: "business", datetime: 1797131850, headline: "Middle item", source: "Reuters", summary: "Summary", url: "https://example.com/m2", related: "" },
          { id: 501, category: "business", datetime: 1797131812, headline: "Oldest item", source: "Reuters", summary: "Summary", url: "https://example.com/m1", related: "" },
        ]);
      }
      if (url === `${FINNHUB_API_URL}/stock/recommendation?symbol=AAPL`) {
        return jsonResponse([{ period: "2026-12-01", strongBuy: 12, buy: 21, hold: 13, sell: 3, strongSell: 2 }]);
      }
      return jsonResponse({ error: "not found" }, 404);
    };

    const client = finnhubClient({ Authorization: "Bearer fh_secret_token" }, request);

    expect(await client.probe()).toEqual({ exchange: "US", isOpen: false, timezone: "America/New_York" });
    expect(await client.invoke("finnhub_get_quote", { symbol: "aapl" })).toMatchObject({ symbol: "AAPL", currentPrice: 338.65 });
    expect(await client.invoke("finnhub_get_company_profile", { symbol: "aapl" })).toMatchObject({ found: true, ticker: "AAPL", name: "Apple Inc." });
    expect(await client.invoke("finnhub_search_symbols", { query: "apple", exchange: "us" })).toMatchObject({ count: 1 });
    expect(await client.invoke("finnhub_get_market_status", { exchange: "us" })).toMatchObject({ exchange: "US", isOpen: false });
    expect(await client.invoke("finnhub_list_company_news", { symbol: "aapl", from: "2026-12-01", to: "2026-12-13" })).toMatchObject({ count: 1 });
    expect(await client.invoke("finnhub_list_market_news", { category: "general", minId: 500 })).toMatchObject({ count: 3, lastId: 503 });
    expect(await client.invoke("finnhub_get_recommendation_trends", { symbol: "aapl" })).toMatchObject({ symbol: "AAPL", count: 1 });

    expect(calls).toHaveLength(8);
    for (const call of calls) {
      expect(call.token).toBe("fh_secret_token");
      expect(call.auth).toBeNull();
    }
  });

  it("validates dates and inputs, rejects malformed payloads, redacts secrets, enforces 4 MiB cap, and aborts on timeout", async () => {
    let upstreamCalls = 0;
    const authFailClient = finnhubClient(
      { Authorization: "Bearer fh_super_secret" },
      async () => {
        upstreamCalls += 1;
        return jsonResponse({ error: "Invalid API key" }, 401);
      },
    );

    await expect(
      authFailClient.invoke("finnhub_list_company_news", { symbol: "AAPL", from: "2026-02-30", to: "2026-03-01" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      authFailClient.invoke("finnhub_list_company_news", { symbol: "AAPL", from: "2026-12-13", to: "2026-12-01" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      authFailClient.invoke("finnhub_get_quote", { symbol: "AAPL", extra: true }),
    ).rejects.toMatchObject({ status: 422 });
    expect(upstreamCalls).toBe(0);

    await expect(authFailClient.probe()).rejects.toMatchObject({ status: 401 });

    const malformedClient = finnhubClient(
      { Authorization: "Bearer fh_secret" },
      async () => jsonResponse(null, 200),
    );
    await expect(malformedClient.invoke("finnhub_get_quote", { symbol: "AAPL" })).rejects.toMatchObject({
      status: 502,
      details: { code: "finnhub_invalid_response" },
    });

    const redactClient = finnhubClient(
      { Authorization: "Bearer fh_super_secret" },
      async () => jsonResponse({ ticker: "AAPL", name: "leaked fh_super_secret" }),
    );
    const sanitized = await redactClient.invoke("finnhub_get_company_profile", { symbol: "AAPL" });
    expect(JSON.stringify(sanitized)).not.toContain("fh_super_secret");

    const oversized = finnhubClient(
      { Authorization: "Bearer fh_secret" },
      async () =>
        new Response(JSON.stringify({ c: 1, pad: "x".repeat(4 * 1024 * 1024 + 1024) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(oversized.invoke("finnhub_get_quote", { symbol: "AAPL" })).rejects.toMatchObject({ status: 502 });

    const controller = new AbortController();
    const slow = finnhubClient(
      { Authorization: "Bearer fh_secret" },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
          setTimeout(() => controller.abort(), 15);
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(slow.invoke("finnhub_get_quote", { symbol: "AAPL" })).rejects.toMatchObject({ status: 504 });
  });
});
