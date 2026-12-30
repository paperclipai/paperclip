import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  MARKETSTACK_TOOLS,
  isCurrentMarketstackCatalogEntry,
  isMarketstackConnection,
  marketstackClient,
  marketstackRisk,
} from "./index.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Marketstack reviewed REST connector", () => {
  it("registers in REST_CONNECTORS with read-only descriptors and hash parity", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "marketstack" } };
    expect(isMarketstackConnection(conn)).toBe(true);
    expect(isMarketstackConnection({ transport: "rest_api", config: { serverUrl: "https://api.marketstack.com" } })).toBe(true);
    expect(isMarketstackConnection({ transport: "mcp_remote", config: { sourceTemplateKey: "marketstack" } })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered).not.toBeNull();
    expect(registered!.sourceTemplateKey).toBe("marketstack");
    expect(MARKETSTACK_TOOLS).toHaveLength(4);

    for (const tool of MARKETSTACK_TOOLS) {
      expect(marketstackRisk(tool.name)).toBe("read");
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      expect(
        isCurrentMarketstackCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
    }
  });

  it("injects access_key query param, strips Authorization, and executes probe and all four tools", async () => {
    const secret = "ms-key/with+special=chars";
    const seen: Array<{ url: URL; auth: string | null }> = [];
    const client = marketstackClient(
      { Authorization: `Bearer ${secret}` },
      async (url, init) => {
        const parsed = new URL(url);
        const headers = new Headers(init.headers);
        seen.push({ url: parsed, auth: headers.get("authorization") });

        if (parsed.pathname === "/v1/exchanges" && parsed.searchParams.get("limit") === "1") {
          return jsonResponse({ pagination: { limit: 1, offset: 0, count: 1, total: 70 }, data: [] });
        }
        if (parsed.pathname === "/v1/eod/latest") {
          return jsonResponse({
            pagination: { limit: 5, offset: 0, count: 1, total: 1 },
            data: [
              {
                symbol: "AAPL",
                exchange: "XNAS",
                date: "2026-12-11T00:00:00+0000",
                open: 341.42,
                high: 342.35,
                low: 338.15,
                close: 338.65,
                volume: 41328814,
                adj_open: 341.42,
                adj_high: 342.35,
                adj_low: 338.15,
                adj_close: 338.65,
                adj_volume: 41328814,
                split_factor: 1,
                dividend: 0,
              },
            ],
          });
        }
        if (parsed.pathname === "/v1/eod") {
          return jsonResponse({
            pagination: { limit: 2, offset: 0, count: 1, total: 5 },
            data: [
              {
                symbol: "AAPL",
                exchange: "XNAS",
                date: "2026-12-10T00:00:00+0000",
                open: 339.0,
                high: 341.0,
                low: 337.0,
                close: 340.5,
                volume: 30000000,
              },
            ],
          });
        }
        if (parsed.pathname === "/v1/tickers") {
          return jsonResponse({
            pagination: { limit: 5, offset: 0, count: 1, total: 1 },
            data: [
              {
                name: "Apple Inc",
                symbol: "AAPL",
                has_intraday: false,
                has_eod: true,
                country: null,
                stock_exchange: {
                  name: "NASDAQ - ALL MARKETS",
                  acronym: "NASDAQ",
                  mic: "XNAS",
                  country_code: "US",
                  city: "NEW YORK",
                },
              },
            ],
          });
        }
        if (parsed.pathname === "/v1/exchanges") {
          return jsonResponse({
            pagination: { limit: 5, offset: 0, count: 1, total: 1 },
            data: [
              {
                name: "NASDAQ - ALL MARKETS",
                acronym: "NASDAQ",
                mic: "XNAS",
                country: null,
                country_code: "US",
                city: "NEW YORK",
                website: "www.nasdaq.com",
                timezone: { timezone: "America/New_York" },
                currency: { code: "USD", name: "US Dollar" },
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    );

    expect(await client.probe()).toEqual({ ok: true, totalExchanges: 70 });

    const latest = await client.invoke("marketstack_get_latest_eod", {
      symbols: ["AAPL"],
      exchange: "XNAS",
      limit: 5,
    });
    expect(latest).toMatchObject({
      total: 1,
      count: 1,
      nextOffset: null,
      bars: [{ symbol: "AAPL", close: 338.65, exchange: "XNAS" }],
    });

    const hist = await client.invoke("marketstack_get_eod", {
      symbols: ["AAPL"],
      dateFrom: "2026-12-01",
      dateTo: "2026-12-11",
      sort: "DESC",
      limit: 2,
    });
    expect(hist).toMatchObject({
      total: 5,
      count: 1,
      nextOffset: 1,
      bars: [{ symbol: "AAPL", close: 340.5 }],
    });

    const tickers = await client.invoke("marketstack_list_tickers", {
      search: "Apple",
      exchange: "XNAS",
      limit: 5,
    });
    expect(tickers).toMatchObject({
      total: 1,
      count: 1,
      nextOffset: null,
      tickers: [{ symbol: "AAPL", name: "Apple Inc", exchangeMic: "XNAS" }],
    });

    const exchanges = await client.invoke("marketstack_list_exchanges", {
      search: "NASDAQ",
      limit: 5,
    });
    expect(exchanges).toMatchObject({
      total: 1,
      count: 1,
      nextOffset: null,
      exchanges: [{ mic: "XNAS", acronym: "NASDAQ", currencyCode: "USD" }],
    });

    expect(seen).toHaveLength(5);
    for (const req of seen) {
      expect(req.auth).toBeNull();
      expect(req.url.searchParams.get("access_key")).toBe(secret);
    }
    expect(seen[2]!.url.searchParams.get("date_from")).toBe("2026-12-01");
    expect(seen[2]!.url.searchParams.get("date_to")).toBe("2026-12-11");
    expect(seen[2]!.url.searchParams.get("sort")).toBe("DESC");
  });

  it("redacts raw and encoded access keys in outputs and errors, enforces limits, and rejects invalid inputs", async () => {
    const secret = "ms-secret/abc+123";
    const encoded = encodeURIComponent(secret);

    expect(() => marketstackClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Marketstack/);

    const client = marketstackClient(
      { Authorization: `Bearer ${secret}` },
      async (url) => {
        if (url.includes("search=leak")) {
          return jsonResponse({
            pagination: { limit: 1, offset: 0, count: 1, total: 1 },
            data: [{ name: `Echo ${secret} and ${encoded}`, acronym: "TEST", mic: "TEST" }],
          });
        }
        if (url.includes("search=apierr")) {
          return jsonResponse({
            error: { code: "function_access_restricted", message: `Denied for ${secret} (${encoded})` },
          });
        }
        if (url.includes("search=oversized")) {
          return new Response("x".repeat(4 * 1024 * 1024 + 64), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("offset=10000")) {
          return jsonResponse({
            pagination: { limit: 1, offset: 10000, count: 1, total: 50000 },
            data: [{ name: "Boundary", acronym: "BND", mic: "XBND" }],
          });
        }
        return jsonResponse({ error: { code: "invalid_access_key", message: "Bad key" } }, 401);
      },
    );

    const leaked = await client.invoke("marketstack_list_exchanges", { search: "leak", limit: 1 });
    const serialized = JSON.stringify(leaked);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(encoded);
    expect(serialized).toContain("[REDACTED]");

    await expect(client.invoke("marketstack_list_exchanges", { search: "apierr" })).rejects.toMatchObject({
      status: 403,
      message: "Denied for [REDACTED] ([REDACTED])",
    });

    const boundary = await client.invoke("marketstack_list_exchanges", { offset: 10000, limit: 1 });
    expect((boundary as { nextOffset: number | null }).nextOffset).toBeNull();

    await expect(client.invoke("marketstack_list_exchanges", { search: "oversized" })).rejects.toMatchObject({
      status: 502,
      details: { code: "marketstack_output_limit" },
    });

    await expect(client.invoke("marketstack_get_latest_eod", { symbols: [] })).rejects.toMatchObject({
      status: 400,
      details: { code: "invalid_input" },
    });
    await expect(client.invoke("marketstack_get_eod", { symbols: ["AAPL"], dateFrom: "2026/12/01" })).rejects.toMatchObject({
      status: 400,
      details: { code: "invalid_input" },
    });
    await expect(client.invoke("marketstack_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "unknown_tool" },
    });
  });

  it("rejects malformed payloads missing a data array in both probe and invoke", async () => {
    const emptyClient = marketstackClient(
      { Authorization: "Bearer test-key" },
      async () => jsonResponse({}),
    );
    await expect(emptyClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "marketstack_invalid_response" },
    });

    const nullDataClient = marketstackClient(
      { Authorization: "Bearer test-key" },
      async () => jsonResponse({ data: null }),
    );
    await expect(nullDataClient.invoke("marketstack_list_exchanges", { limit: 1 })).rejects.toMatchObject({
      status: 502,
      details: { code: "marketstack_invalid_response" },
    });
  });
});
