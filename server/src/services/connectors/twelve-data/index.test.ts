import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  TWELVE_DATA_API_URL,
  TWELVE_DATA_CATALOG_TOOLS,
  TWELVE_DATA_METHOD,
  TWELVE_DATA_TOOLS,
  isCurrentTwelveDataCatalogEntry,
  isTwelveDataConnection,
  twelveDataClient,
  twelveDataRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Twelve Data REST connector", () => {
  it("registers in restConnectorFor, checks transport/template/method/url, and validates risk + catalog currency", () => {
    const validConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "twelve-data", connectionMethodKey: TWELVE_DATA_METHOD, url: TWELVE_DATA_API_URL },
    };
    expect(restConnectorFor(validConn)?.sourceTemplateKey).toBe("twelve-data");
    expect(isTwelveDataConnection(validConn)).toBe(true);
    expect(isTwelveDataConnection({ transport: "mcp", config: validConn.config })).toBe(false);
    expect(
      isTwelveDataConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "twelve-data", connectionMethodKey: TWELVE_DATA_METHOD, url: "https://evil.example" },
      }),
    ).toBe(false);

    expect(twelveDataRisk("twelvedata_get_quote")).toBe("read");
    expect(twelveDataRisk("twelvedata_unknown")).toBe("destructive");

    const first = TWELVE_DATA_CATALOG_TOOLS[0]!;
    expect(
      isCurrentTwelveDataCatalogEntry({
        toolName: first.name,
        schemaHash: stableHash(first.inputSchema),
        versionHash: descriptorHash(first, "read"),
        riskLevel: "read",
      }),
    ).toBe(true);
    expect(
      isCurrentTwelveDataCatalogEntry({
        toolName: first.name,
        schemaHash: "stale",
        versionHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 6 tools with exact URLs, Authorization: apikey header, and secret sanitization", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const method = (init.method ?? "GET").toUpperCase();
      seen.push({ url, method, headers });

      if (url === "https://api.twelvedata.com/api_usage" && method === "GET") {
        return jsonResponse({
          timestamp: "2026-12-13 06:31:52",
          current_usage: 1,
          plan_limit: 8,
          daily_usage: 5,
          plan_daily_limit: 800,
          plan_category: "basic",
        });
      }
      if (url === "https://api.twelvedata.com/quote?symbol=AAPL&exchange=NASDAQ" && method === "GET") {
        return jsonResponse({
          symbol: "AAPL",
          name: "Apple Inc.",
          exchange: "NASDAQ",
          mic_code: "XNGS",
          currency: "USD",
          datetime: "2026-12-11",
          open: "341.42",
          high: "342.35",
          low: "338.15",
          close: "338.65",
          previous_close: "341.43",
          change: "-2.78",
          percent_change: "-0.81",
          volume: "41301200",
          is_market_open: false,
          fifty_two_week: { low: "243.42", high: "360.83" },
        });
      }
      if (url === "https://api.twelvedata.com/price?symbol=AAPL" && method === "GET") {
        return jsonResponse({ price: "338.45001" });
      }
      if (
        url === "https://api.twelvedata.com/time_series?symbol=AAPL&interval=1day&outputsize=2&start_date=2026-12-09&end_date=2026-12-11" &&
        method === "GET"
      ) {
        return jsonResponse({
          meta: { symbol: "AAPL", interval: "1day", currency: "USD", exchange: "NASDAQ", exchange_timezone: "America/New_York", type: "Common Stock" },
          values: [
            { datetime: "2026-12-11", open: "341.42", high: "342.35", low: "338.15", close: "338.65", volume: "41301200" },
            { datetime: "2026-12-10", open: "348.20", high: "351.78", low: "340.87", close: "341.43", volume: "40286200" },
          ],
          status: "ok",
        });
      }
      if (url === "https://api.twelvedata.com/symbol_search?symbol=AAPL&outputsize=5" && method === "GET") {
        return jsonResponse({
          data: [{ symbol: "AAPL", instrument_name: "Apple Inc.", exchange: "NASDAQ", mic_code: "XNGS", instrument_type: "Common Stock", country: "United States", currency: "USD" }],
          status: "ok",
        });
      }
      if (url === "https://api.twelvedata.com/market_state?exchange=NASDAQ&code=XNGS" && method === "GET") {
        return jsonResponse([
          { name: "NASDAQ", code: "XNGS", country: "United States", is_market_open: false, time_to_open: "31:58:20", time_to_close: "00:00:00" },
        ]);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = twelveDataClient({ Authorization: "Bearer td_secret_key_123456" }, request);
    await expect(client.probe()).resolves.toMatchObject({ connected: true, planCategory: "basic", planLimit: 8 });

    const quote = await client.invoke("twelvedata_get_quote", { symbol: "AAPL", exchange: "NASDAQ" });
    const price = await client.invoke("twelvedata_get_price", { symbol: "AAPL" });
    const series = await client.invoke("twelvedata_get_time_series", {
      symbol: "AAPL",
      interval: "1day",
      outputsize: 2,
      startDate: "2026-12-09",
      endDate: "2026-12-11",
    });
    const search = await client.invoke("twelvedata_symbol_search", { symbol: "AAPL", outputsize: 5 });
    const market = await client.invoke("twelvedata_get_market_state", { exchange: "NASDAQ", code: "XNGS" });
    const usage = await client.invoke("twelvedata_get_api_usage", {});

    expect(quote).toMatchObject({ symbol: "AAPL", close: "338.65", fiftyTwoWeekHigh: "360.83" });
    expect(price).toEqual({ symbol: "AAPL", exchange: null, price: "338.45001" });
    expect(series).toMatchObject({ count: 2, meta: { symbol: "AAPL", interval: "1day" } });
    expect(search).toMatchObject({ count: 1, matches: [expect.objectContaining({ symbol: "AAPL", exchange: "NASDAQ" })] });
    expect(market).toMatchObject({ count: 1, exchanges: [expect.objectContaining({ code: "XNGS", isMarketOpen: false })] });
    expect(usage).toMatchObject({ planCategory: "basic", planDailyLimit: 800 });

    for (const call of seen) {
      expect(call.headers.Authorization).toBe("apikey td_secret_key_123456");
      expect(call.url).not.toContain("apikey=");
    }
  });

  it("rejects invalid inputs, impossible dates, logical HTTP-200 API errors, HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    expect(() => twelveDataClient({}, vi.fn(async () => jsonResponse({})))).toThrow(/Twelve Data API key is missing/);

    const client = twelveDataClient({ Authorization: "apikey td_test_key" }, vi.fn(async () => jsonResponse({})));
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["twelvedata_get_quote", { symbol: "AAPL;DROP" }, { symbol: "AAPL", extra: true }],
      ["twelvedata_get_price", { symbol: "" }, { symbol: "AAPL", extra: true }],
      ["twelvedata_get_time_series", { symbol: "AAPL", interval: "1day", startDate: "2026-02-30" }, { symbol: "AAPL", interval: "1day", extra: true }],
      ["twelvedata_symbol_search", { symbol: "AAPL", outputsize: 999 }, { symbol: "AAPL", extra: true }],
      ["twelvedata_get_market_state", { code: "bad-mic" }, { extra: true }],
      ["twelvedata_get_api_usage", { extra: true }, { extra: 1 }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(TWELVE_DATA_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(
      client.invoke("twelvedata_get_time_series", { symbol: "AAPL", interval: "1day", startDate: "2026-12-12", endDate: "2026-12-10" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("twelvedata_unknown", {})).rejects.toMatchObject({ status: 404 });

    const logical401 = twelveDataClient(
      { Authorization: "apikey bad_key" },
      vi.fn(async () => jsonResponse({ code: 401, message: "apikey is invalid", status: "error" })),
    );
    await expect(logical401.probe()).rejects.toMatchObject({ status: 401, details: { code: "twelvedata_unauthorized" } });

    const logical400WithSecret = twelveDataClient(
      { Authorization: "apikey td_leaked_secret_999" },
      vi.fn(async () => jsonResponse({ code: 400, message: "Invalid symbol for key td_leaked_secret_999", status: "error" })),
    );
    await expect(logical400WithSecret.invoke("twelvedata_get_price", { symbol: "AAPL" })).rejects.toThrow(/Invalid symbol for key/);
    try {
      await logical400WithSecret.invoke("twelvedata_get_price", { symbol: "AAPL" });
    } catch (err) {
      expect(String(err)).not.toContain("td_leaked_secret_999");
    }

    const logical429 = twelveDataClient(
      { Authorization: "apikey td_test_key" },
      vi.fn(async () => jsonResponse({ code: 429, message: "API credits exhausted", status: "error" })),
    );
    await expect(logical429.invoke("twelvedata_get_price", { symbol: "AAPL" })).rejects.toMatchObject({
      status: 429,
      details: { code: "twelvedata_rate_limited" },
    });

    const hugeClient = twelveDataClient(
      { Authorization: "apikey td_test_key" },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("twelvedata_get_price", { symbol: "AAPL" })).rejects.toMatchObject({
      status: 502,
      details: { code: "twelvedata_output_limit" },
    });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = twelveDataClient({ Authorization: "apikey td_test_key" }, vi.fn(async () => jsonResponse({})), abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });
  });
});
